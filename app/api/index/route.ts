import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  type IngestResult,
  createPostgresStore,
  getSqlInstance,
  hashRmBytes,
  ingestPage,
  addOcrLayers,
  persistVersion,
} from "@/lib/page-index";
import { ocrPage, embedText } from "@/lib/page-index/models";
import { listDocuments, type Document, parseRm, strokesToSvg } from "@/lib/remarkable";
import { svgToPng } from "@/lib/rm/png";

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

type ProgressStats = {
  processed: number;
  skipped: number;
  restricted: number;
  failed: number;
  remaining: number;
  done: boolean;
};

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

  const sql = getSqlInstance();
  if (!sql) {
    return Response.json({ error: "DATABASE_URL not set" }, { status: 503 });
  }

  const schemaPath = join(process.cwd(), "lib/page-index/schema.sql");
  const schema = await readFile(schemaPath, "utf-8");
  await sql.unsafe(schema);

  let limit: number | undefined;
  try {
    const body = (await request.json()) as { limit?: number };
    if (typeof body.limit === "number") {
      limit = Math.max(1, Math.min(1000, Math.floor(body.limit)));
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
  let totalPages = 0;
  let processedPages = 0;

  for (const doc of documents) {
    const pages = await resolvePages(doc);
    totalPages += pages.length;

    for (const { pageId, rmBytes } of pages) {
      if (limit !== undefined && stats.processed >= limit) {
        stats.remaining = totalPages - processedPages;
        stats.done = false;
        return Response.json(stats);
      }

      if (Date.now() - startTime > (maxDuration - 10) * 1000) {
        stats.remaining = totalPages - processedPages;
        stats.done = false;
        return Response.json(stats);
      }

      processedPages++;
      const assetId = `${doc.id}/${pageId}`;
      seenAssets.add(assetId);

      const sha256 = hashRmBytes(rmBytes);

      const existingVersion = await sql<{ id: string; provenance: string }[]>`
        SELECT v.id, l.provenance
        FROM page_versions v
        LEFT JOIN page_text_layers l ON l.version_id = v.id
        WHERE v.asset_id = ${assetId} AND v.sha256 = ${sha256}
      `;

      if (existingVersion.length > 0) {
        const hasOcr = existingVersion.some((row) => row.provenance === "ocr");
        if (hasOcr) {
          stats.skipped++;
          continue;
        }

        // Re-OCR existing version: re-render and add missing layers
        try {
          const parsed = parseRm(rmBytes);
          const svg = strokesToSvg(parsed.strokes);
          const pngBytes = await svgToPng(svg);

          const { ocr, summary } = await ocrPage(pngBytes);
          const layers: Array<{ provenance: "native" | "ocr" | "vision" | "vision_summary"; text: string }> = [
            { provenance: "ocr", text: ocr },
          ];
          if (summary) {
            layers.push({ provenance: "vision_summary", text: summary });
          }

          await store.putLayers(existingVersion[0].id, layers, embedText);
          stats.processed++;
          continue;
        } catch {
          stats.failed++;
          continue;
        }
      }

      try {
        let result = await ingestPage(rmBytes, assetId, doc.id, store);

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

  // Only hide assets when the entire library was walked
  stats.done = true;
  const allAssetIds = await sql<{ id: string }[]>`SELECT id FROM page_assets WHERE source = 'remarkable'`;
  for (const { id } of allAssetIds) {
    if (!seenAssets.has(id)) {
      await store.hideAsset(id);
    }
  }

  return Response.json(stats);
}
