import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { generateText } from "ai";
import {
  type IngestResult,
  createPostgresStore,
  hashRmBytes,
  ingestPage,
  addOcrLayers,
  persistVersion,
} from "@/lib/page-index";
import { listDocuments, type Document } from "@/lib/remarkable";

export const maxDuration = 300;

function unauthorized(): Response {
  return new Response("Unauthorized", {
    status: 401,
    headers: { "WWW-Authenticate": "Bearer" },
  });
}

function tokensEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

function authorize(request: Request): Response | null {
  const secret = process.env.REMARKCP_AUTH_SECRET;
  if (!secret) {
    return new Response("Service Unavailable", { status: 503 });
  }

  const header = request.headers.get("authorization");
  if (!header) return unauthorized();

  const space = header.indexOf(" ");
  const scheme = space === -1 ? header : header.slice(0, space);
  const token = space === -1 ? "" : header.slice(space + 1);
  if (scheme.toLowerCase() !== "bearer" || !token || !tokensEqual(token, secret)) {
    return unauthorized();
  }

  return null;
}

async function ensureSchema(sql: ReturnType<typeof import("postgres").default>): Promise<void> {
  const schemaPath = join(process.cwd(), "lib/page-index/schema.sql");
  const schema = await readFile(schemaPath, "utf-8");
  await sql.unsafe(schema);
}

type ProgressStats = {
  processed: number;
  skipped: number;
  restricted: number;
  failed: number;
  remaining: number;
  done: boolean;
};

type OcrResult = { ocr: string; summary?: string };

async function ocrPage(pngBytes: Uint8Array): Promise<OcrResult> {
  const model = process.env.AI_GATEWAY_API_KEY ? "openai:google/gemini-2.5-flash" : "google/gemini-2.5-flash";
  const result = await generateText({
    model,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            image: pngBytes,
          },
          {
            type: "text",
            text: "Return JSON: ocr (verbatim handwriting transcription) and summary (one index line plus a short layout description when the page is a sketch/diagram).",
          },
        ],
      },
    ],
  });

  try {
    return JSON.parse(result.text) as OcrResult;
  } catch {
    return { ocr: result.text };
  }
}

async function embedText(text: string): Promise<number[]> {
  const model = process.env.AI_GATEWAY_API_KEY ? "openai:openai/text-embedding-3-small" : "openai/text-embedding-3-small";
  const { embedMany } = await import("ai");
  const result = await embedMany({ model, values: [text] });
  return result.embeddings[0] ?? [];
}

async function resolvePages(doc: Document): Promise<Array<{ pageId: string; rmBytes: Uint8Array }>> {
  // shortcut: only process notebooks for now; PDF/EPUB later
  if (doc.fileType !== "notebook") return [];

  const { listDocumentFiles, findRmFile } = await import("@/lib/remarkable");
  const files = await listDocumentFiles(doc.hash, doc.id);

  const contentEntry = files.find((file) => file.id.endsWith(".content"));
  if (!contentEntry) return [];

  const { getFile } = await import("@/lib/remarkable");
  let content: Record<string, unknown>;
  try {
    content = JSON.parse(new TextDecoder().decode(await getFile(contentEntry))) as Record<string, unknown>;
  } catch {
    return [];
  }

  const pages = content.pages;
  if (!Array.isArray(pages) || !pages.every((id) => typeof id === "string")) {
    return [];
  }

  const result: Array<{ pageId: string; rmBytes: Uint8Array }> = [];
  for (const pageId of pages) {
    const rm = findRmFile(files, pageId);
    if (!rm) continue;
    try {
      const rmBytes = await getFile(rm);
      result.push({ pageId, rmBytes });
    } catch {
      // skip missing pages
    }
  }
  return result;
}

export async function POST(request: Request): Promise<Response> {
  const authError = authorize(request);
  if (authError) return authError;

  const store = createPostgresStore();
  if (!store) {
    return Response.json({ error: "DATABASE_URL not set" }, { status: 503 });
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const postgres = (require("postgres") as { default: typeof import("postgres").default }).default;
  const sql = postgres(process.env.DATABASE_URL!);

  await ensureSchema(sql);

  let limit: number | undefined;
  try {
    const body = (await request.json()) as { limit?: number };
    if (typeof body.limit === "number" && body.limit > 0) {
      limit = body.limit;
    }
  } catch {
    // empty body is fine
  }

  const startTime = Date.now();
  const stats: ProgressStats = {
    processed: 0,
    skipped: 0,
    restricted: 0,
    failed: 0,
    remaining: 0,
    done: false,
  };

  const documents = await listDocuments();
  const seenAssets = new Set<string>();

  for (const doc of documents) {
    if (limit !== undefined && stats.processed >= limit) {
      stats.remaining = documents.length - documents.indexOf(doc);
      break;
    }

    if (Date.now() - startTime > (maxDuration - 10) * 1000) {
      stats.remaining = documents.length - documents.indexOf(doc);
      break;
    }

    const pages = await resolvePages(doc);

    for (const { pageId, rmBytes } of pages) {
      if (limit !== undefined && stats.processed >= limit) break;

      const assetId = `${doc.id}/${pageId}`;
      seenAssets.add(assetId);

      const sha256 = hashRmBytes(rmBytes);

      // Check if version already has OCR layers
      const existingLayers = await sql<{ provenance: string }[]>`
        SELECT l.provenance
        FROM page_text_layers l
        JOIN page_versions v ON v.id = l.version_id
        WHERE v.asset_id = ${assetId} AND v.sha256 = ${sha256}
      `;
      const hasOcr = existingLayers.some((row) => row.provenance === "ocr");

      if (await store.hasVersion(assetId, sha256)) {
        if (hasOcr) {
          stats.skipped++;
          continue;
        }
        // Re-OCR versions missing ocr layer
      }

      try {
        let result: IngestResult;
        if (hasOcr) {
          stats.skipped++;
          continue;
        }

        result = await ingestPage(rmBytes, assetId, doc.id, store);

        if (result.version.restricted) {
          stats.restricted++;
          await persistVersion(result, store);
          continue;
        }

        if (result.needsModel && result.version.pngBytes) {
          result = await addOcrLayers(result, ocrPage);
        }

        await persistVersion(result, store, embedText);

        if (result.version.restricted) {
          stats.restricted++;
        } else {
          stats.processed++;
        }
      } catch (err) {
        if (err && typeof err === "object" && "code" in err && err.code === "already_indexed") {
          stats.skipped++;
        } else {
          stats.failed++;
        }
      }
    }
  }

  // Hide assets no longer in the library
  const allAssetIds = await sql<{ id: string }[]>`SELECT id FROM page_assets WHERE source = 'remarkable'`;
  for (const { id } of allAssetIds) {
    if (!seenAssets.has(id)) {
      await store.hideAsset(id);
    }
  }

  stats.done = stats.remaining === 0;

  return Response.json(stats);
}
