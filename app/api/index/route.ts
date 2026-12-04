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

async function resolvePagesLazy(
  doc: Document,
): Promise<Array<{ pageId: string; hash: string; getBytes: () => Promise<Uint8Array> }>> {
  // shortcut: only process notebooks for now; PDF/EPUB later
  if (doc.fileType !== "notebook") return [];

  const { listDocumentFiles, findRmFile, getFile } = await import("@/lib/remarkable");
  const files = await listDocumentFiles(doc.hash, doc.id);

  const contentEntry = files.find((file) => file.id.endsWith(".content"));
  if (!contentEntry) return [];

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

  const result: Array<{ pageId: string; hash: string; getBytes: () => Promise<Uint8Array> }> = [];
  for (const pageId of pages) {
    const rm = findRmFile(files, pageId);
    if (!rm) continue;
    result.push({
      pageId,
      hash: rm.hash,
      getBytes: () => getFile(rm),
    });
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
    const pages = await resolvePagesLazy(doc);
    totalPages += pages.length;

    for (const { pageId, hash, getBytes } of pages) {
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

      // Check if version exists and has OCR using the entry hash before downloading
      const existingVersion = await sql<{ id: string; restricted: boolean; provenance: string | null }[]>`
        SELECT v.id, v.restricted, l.provenance
        FROM page_versions v
        LEFT JOIN page_text_layers l ON l.version_id = v.id
        WHERE v.asset_id = ${assetId} AND v.sha256 = ${hash}
      `;

      if (existingVersion.length > 0) {
        const isRestricted = existingVersion[0].restricted;
        if (isRestricted) {
          stats.restricted++;
          continue;
        }

        const hasOcr = existingVersion.some((row) => row.provenance === "ocr");
        if (hasOcr) {
          stats.skipped++;
          continue;
        }

        // Re-OCR: download and process through the same path as new pages
        const rmBytes = await getBytes();
        const computedHash = hashRmBytes(rmBytes);
        if (computedHash !== hash) {
          // Hash mismatch; use computed hash
          const recheck = await sql<{ id: string; restricted: boolean }[]>`
            SELECT v.id, v.restricted FROM page_versions v
            WHERE v.asset_id = ${assetId} AND v.sha256 = ${computedHash}
          `;
          if (recheck.length > 0) {
            if (recheck[0].restricted) {
              stats.restricted++;
            } else {
              stats.skipped++;
            }
            continue;
          }
        }

        try {
          let result = await ingestPage(rmBytes, assetId, doc.id, store);

          if (result.version.restricted) {
            await persistVersion(result, store);
            // Mark existing version as restricted
            await sql`UPDATE page_versions SET restricted = true WHERE id = ${existingVersion[0].id}`;
            await sql`DELETE FROM page_chunks WHERE version_id = ${existingVersion[0].id}`;
            await sql`DELETE FROM page_text_layers WHERE version_id = ${existingVersion[0].id}`;
            stats.restricted++;
            continue;
          }

          if (result.needsModel && result.version.pngBytes) {
            result = await addOcrLayers(result, ocrPage);
          }

          if (result.version.restricted) {
            await persistVersion(result, store);
            await sql`UPDATE page_versions SET restricted = true WHERE id = ${existingVersion[0].id}`;
            await sql`DELETE FROM page_chunks WHERE version_id = ${existingVersion[0].id}`;
            await sql`DELETE FROM page_text_layers WHERE version_id = ${existingVersion[0].id}`;
            stats.restricted++;
          } else {
            // Add layers to existing version
            await store.putLayers(existingVersion[0].id, result.layers, embedText);
            stats.processed++;
          }
          continue;
        } catch {
          stats.failed++;
          continue;
        }
      }

      // New version: download and process
      const rmBytes = await getBytes();
      const computedHash = hashRmBytes(rmBytes);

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
