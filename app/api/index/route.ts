import { createHash, timingSafeEqual } from "node:crypto";
import {
  type PageStore,
  type IngestResult,
  createPostgresStore,
  getSqlInstance,
  hashRmBytes,
  addOcrLayers,
} from "@/lib/page-index";
import { preparePage, type PreparedPage } from "@/lib/page-index/prepare";
import { ocrPage, embedText } from "@/lib/page-index/models";
import {
  listDocuments,
  pageIdsFromContent,
  isTrashed,
  type Document,
  type FileEntry,
} from "@/lib/remarkable";

export const maxDuration = 300;

const SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS page_assets (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT 'remarkable',
  notebook_id TEXT NOT NULL,
  hidden BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_page_assets_notebook ON page_assets(notebook_id) WHERE NOT hidden;

CREATE TABLE IF NOT EXISTS page_versions (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES page_assets(id),
  sha256 TEXT NOT NULL,
  blob_key TEXT,
  restricted BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(asset_id, sha256)
);

CREATE INDEX IF NOT EXISTS idx_page_versions_asset ON page_versions(asset_id);
CREATE INDEX IF NOT EXISTS idx_page_versions_sha ON page_versions(sha256);

CREATE TABLE IF NOT EXISTS page_text_layers (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES page_versions(id),
  provenance TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK(provenance IN ('native', 'ocr', 'vision', 'vision_summary')),
  UNIQUE(version_id, provenance)
);

CREATE INDEX IF NOT EXISTS idx_page_text_layers_version ON page_text_layers(version_id);

CREATE TABLE IF NOT EXISTS page_chunks (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES page_versions(id),
  layer_id TEXT NOT NULL REFERENCES page_text_layers(id),
  text TEXT NOT NULL,
  tsvector tsvector,
  embedding vector(1536),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_page_chunks_version ON page_chunks(version_id);
CREATE INDEX IF NOT EXISTS idx_page_chunks_layer ON page_chunks(layer_id);
CREATE INDEX IF NOT EXISTS idx_page_chunks_tsvector ON page_chunks USING gin(tsvector);
CREATE INDEX IF NOT EXISTS idx_page_chunks_embedding ON page_chunks USING hnsw(embedding vector_cosine_ops);
`;

type ProgressStats = {
  processed: number;
  skipped: number;
  restricted: number;
  failed: number;
  documentsRemaining: number;
  done: boolean;
};

type VersionInfo = {
  versionId: string;
  restricted: boolean;
  hasOcr: boolean;
};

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
  const check = await sql`
    SELECT to_regclass('page_versions') as exists,
           EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_name = 'page_chunks' AND column_name = 'embedding'
           ) as has_embedding
  `;
  if (!check[0]?.exists || !check[0]?.has_embedding) {
    await sql.unsafe(SCHEMA_SQL);
  }
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += limit) {
    const batch = items.slice(i, i + limit);
    results.push(...(await Promise.all(batch.map(fn))));
  }
  return results;
}

async function markRestricted(
  store: PageStore,
  sql: ReturnType<typeof import("postgres").default>,
  assetId: string,
  sha256: string,
): Promise<void> {
  await store.putVersion(assetId, sha256, null, true);
}

async function computeEmbeddings(
  layers: Array<{ provenance: string; text: string }>,
  signal: AbortSignal,
): Promise<Array<{ provenance: string; text: string; embedding: number[] | null }>> {
  const embedPromise = Promise.all(
    layers.map(async (layer) => ({
      ...layer,
      embedding: await embedText(layer.text),
    })),
  );

  const timeoutPromise = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("timeout")));
  });

  try {
    return await Promise.race([embedPromise, timeoutPromise]);
  } catch {
    return layers.map((layer) => ({ ...layer, embedding: null }));
  }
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

  // Advisory lock: only one index pass at a time
  const lockResult = await sql<{ locked: boolean }[]>`SELECT pg_try_advisory_lock(1234567890) as locked`;
  if (!lockResult[0]?.locked) {
    return Response.json({ error: "Index pass already in progress" }, { status: 409 });
  }

  try {
    return await runIndexPass(request, store, sql);
  } finally {
    await sql`SELECT pg_advisory_unlock(1234567890)`;
  }
}

async function runIndexPass(
  request: Request,
  store: PageStore,
  sql: ReturnType<typeof import("postgres").default>,
): Promise<Response> {
  await ensureSchema(sql);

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
  const deadline = startTime + (maxDuration - 60) * 1000;
  const stats: ProgressStats = {
    processed: 0,
    skipped: 0,
    restricted: 0,
    failed: 0,
    documentsRemaining: 0,
    done: false,
  };

  const documents = await listDocuments();
  const docMap = new Map(documents.map((doc) => [doc.id, doc]));
  const seenAssets = new Set<string>();
  let walkComplete = true;
  let droppedCount = 0;

  // Upfront query: get all versions with their state
  const allVersions = await sql<{ asset_id: string; sha256: string; id: string; restricted: boolean; has_ocr: boolean }[]>`
    SELECT 
      v.asset_id,
      v.sha256,
      v.id,
      v.restricted,
      EXISTS(SELECT 1 FROM page_text_layers l WHERE l.version_id = v.id AND l.provenance = 'ocr') as has_ocr
    FROM page_versions v
  `;
  const versionMap = new Map<string, VersionInfo>();
  for (const row of allVersions) {
    versionMap.set(`${row.asset_id}:${row.sha256}`, {
      versionId: row.id,
      restricted: row.restricted,
      hasOcr: row.has_ocr,
    });
  }

  // Prefetch .content files
  const notebooksToFetch = documents.filter(
    (doc) => doc.fileType === "notebook" && !isTrashed(doc, docMap),
  );
  const contentMap = new Map<string, Record<string, unknown>>();
  
  await mapLimit(notebooksToFetch, 8, async (doc) => {
    const files = doc.files;
    const contentEntry = files.find((f) => f.id.endsWith(".content"));
    if (!contentEntry) {
      droppedCount++;
      return;
    }
    try {
      const { getFile } = await import("@/lib/remarkable");
      const bytes = await getFile(contentEntry);
      const content = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
      contentMap.set(doc.id, content);
    } catch {
      droppedCount++;
    }
  });

  // Set walkComplete=false if we dropped any documents
  if (droppedCount > 0) {
    walkComplete = false;
  }

  for (let docIndex = 0; docIndex < documents.length; docIndex++) {
    const doc = documents[docIndex];

    // Skip trashed documents (including those in trashed folders)
    if (isTrashed(doc, docMap)) continue;

    // Check deadline before each document
    if (Date.now() >= deadline) {
      stats.documentsRemaining = documents.length - docIndex;
      return Response.json(stats);
    }

    if (limit !== undefined && stats.processed >= limit) {
      stats.documentsRemaining = documents.length - docIndex;
      return Response.json(stats);
    }

    // Only process notebooks
    if (doc.fileType !== "notebook") continue;

    // Get content from prefetched map
    const content = contentMap.get(doc.id);
    if (!content) continue;

    const files = doc.files;
    const pageRefs = pageIdsFromContent(content, files);

    for (const { id: pageId } of pageRefs) {
      if (Date.now() >= deadline) {
        stats.documentsRemaining = documents.length - docIndex;
        return Response.json(stats);
      }

      if (limit !== undefined && stats.processed >= limit) {
        stats.documentsRemaining = documents.length - docIndex;
        return Response.json(stats);
      }

      const { findRmFile } = await import("@/lib/remarkable");
      const rmFile = findRmFile(files, pageId);
      if (!rmFile) continue;

      const assetId = `${doc.id}/${pageId}`;
      seenAssets.add(assetId);

      // Check version using entry hash
      const versionKey = `${assetId}:${rmFile.hash}`;
      const existing = versionMap.get(versionKey);

      if (existing) {
        if (existing.restricted) {
          stats.restricted++;
          continue;
        }
        if (existing.hasOcr) {
          stats.skipped++;
          continue;
        }

        // Re-OCR path: download and process
        try {
          const { getFile } = await import("@/lib/remarkable");
          const rmBytes = await getFile(rmFile);
          const computedHash = hashRmBytes(rmBytes);

          // Verify hash
          if (computedHash !== rmFile.hash) {
            const computedKey = `${assetId}:${computedHash}`;
            const computedVersion = versionMap.get(computedKey);
            if (computedVersion) {
              if (computedVersion.restricted) {
                stats.restricted++;
              } else {
                stats.skipped++;
              }
              continue;
            }
          }

          const prepared = await preparePage(rmBytes, assetId, computedHash);

          if (prepared.restricted) {
            await markRestricted(store, sql, assetId, computedHash);
            stats.restricted++;
            continue;
          }

        // Run OCR with timeout
        const timeLeft = deadline - Date.now();
        const signal = AbortSignal.timeout(Math.max(1, Math.min(timeLeft, 45000)));
        const ingestResult: IngestResult = {
          version: {
            assetId: prepared.assetId,
            sha256: prepared.sha256,
            pngBytes: prepared.pngBytes,
            nativeText: prepared.nativeText,
            restricted: prepared.restricted,
          },
          layers: prepared.layers,
          needsModel: true,
        };
        let result: IngestResult = ingestResult;
        try {
          result = await addOcrLayers(result, (pngBytes) => ocrPage(pngBytes, signal));
        } catch (err) {
          // OCR failure counts as failed
          stats.failed++;
          continue;
        }
        
        // If OCR didn't add an ocr layer, count as failed
        const hasOcrLayer = result.layers.some((l) => l.provenance === "ocr");
        if (!hasOcrLayer && result.needsModel) {
          stats.failed++;
          continue;
        }

        if (result.version.restricted) {
          await markRestricted(store, sql, assetId, computedHash);
          stats.restricted++;
          continue;
        }

        // Compute embeddings before transaction
        const layersWithEmbeddings = await computeEmbeddings(result.layers, signal);

          // Add layers to existing version - use RETURNING to avoid duplicate chunks
          await sql.begin(async (tx) => {
            for (const layer of layersWithEmbeddings) {
              const inserted = await tx<{ id: string }[]>`
                INSERT INTO page_text_layers (id, version_id, provenance, text)
                VALUES (gen_random_uuid()::text, ${existing.versionId}, ${layer.provenance}, ${layer.text})
                ON CONFLICT (version_id, provenance) DO NOTHING
                RETURNING id
              `;

              // Only insert chunk if we actually created a new layer
              if (inserted.length > 0) {
                const layerId = inserted[0].id;
                if (layer.embedding && layer.embedding.length === 1536) {
                  await tx`
                    INSERT INTO page_chunks (id, version_id, layer_id, text, tsvector, embedding)
                    VALUES (gen_random_uuid()::text, ${existing.versionId}, ${layerId}, ${layer.text}, to_tsvector('english', ${layer.text}), ${JSON.stringify(layer.embedding)}::vector)
                    ON CONFLICT (layer_id) DO NOTHING
                  `;
                } else {
                  await tx`
                    INSERT INTO page_chunks (id, version_id, layer_id, text, tsvector)
                    VALUES (gen_random_uuid()::text, ${existing.versionId}, ${layerId}, ${layer.text}, to_tsvector('english', ${layer.text}))
                    ON CONFLICT (layer_id) DO NOTHING
                  `;
                }
              }
            }
          });

          stats.processed++;
        } catch {
          stats.failed++;
        }
        continue;
      }

      // New version path
      try {
        const { getFile } = await import("@/lib/remarkable");
        const rmBytes = await getFile(rmFile);
        const computedHash = hashRmBytes(rmBytes);

        // Check if computedHash version already exists (hash mismatch case)
        const computedKey = `${assetId}:${computedHash}`;
        const computedVersion = versionMap.get(computedKey);
        if (computedVersion) {
          if (computedVersion.restricted) {
            stats.restricted++;
          } else if (computedVersion.hasOcr) {
            stats.skipped++;
          } else {
            // Has computedHash version but no OCR - treat as re-OCR
            stats.skipped++;
          }
          continue;
        }

        const prepared = await preparePage(rmBytes, assetId, computedHash);

        if (prepared.restricted) {
          await store.putAsset(assetId, doc.id);
          await markRestricted(store, sql, assetId, computedHash);
          stats.restricted++;
          continue;
        }

        const timeLeft = deadline - Date.now();
        const signal = AbortSignal.timeout(Math.max(1, Math.min(timeLeft, 45000)));
        const ingestResult: IngestResult = {
          version: {
            assetId: prepared.assetId,
            sha256: prepared.sha256,
            pngBytes: prepared.pngBytes,
            nativeText: prepared.nativeText,
            restricted: prepared.restricted,
          },
          layers: prepared.layers,
          needsModel: true,
        };
        let result: IngestResult = ingestResult;
        try {
          result = await addOcrLayers(result, (pngBytes) => ocrPage(pngBytes, signal));
        } catch (err) {
          stats.failed++;
          continue;
        }

        // If OCR didn't add an ocr layer, count as failed
        const hasOcrLayer = result.layers.some((l) => l.provenance === "ocr");
        if (!hasOcrLayer && result.needsModel) {
          stats.failed++;
          continue;
        }

        if (result.version.restricted) {
          await store.putAsset(assetId, doc.id);
          await markRestricted(store, sql, assetId, computedHash);
          stats.restricted++;
          continue;
        }

        // Compute embeddings before transaction
        const layersWithEmbeddings = await computeEmbeddings(result.layers, signal);

        // Store new version
        await store.putAsset(assetId, doc.id);
        const versionId = await store.putVersion(assetId, computedHash, result.version.pngBytes, false);

        await sql.begin(async (tx) => {
          for (const layer of layersWithEmbeddings) {
            const inserted = await tx<{ id: string }[]>`
              INSERT INTO page_text_layers (id, version_id, provenance, text)
              VALUES (gen_random_uuid()::text, ${versionId}, ${layer.provenance}, ${layer.text})
              ON CONFLICT (version_id, provenance) DO NOTHING
              RETURNING id
            `;

            if (inserted.length > 0) {
              const layerId = inserted[0].id;
              if (layer.embedding && layer.embedding.length === 1536) {
                await tx`
                  INSERT INTO page_chunks (id, version_id, layer_id, text, tsvector, embedding)
                  VALUES (gen_random_uuid()::text, ${versionId}, ${layerId}, ${layer.text}, to_tsvector('english', ${layer.text}), ${JSON.stringify(layer.embedding)}::vector)
                  ON CONFLICT (layer_id) DO NOTHING
                `;
              } else {
                await tx`
                  INSERT INTO page_chunks (id, version_id, layer_id, text, tsvector)
                  VALUES (gen_random_uuid()::text, ${versionId}, ${layerId}, ${layer.text}, to_tsvector('english', ${layer.text}))
                  ON CONFLICT (layer_id) DO NOTHING
                `;
              }
            }
          }
        });

        stats.processed++;
      } catch {
        stats.failed++;
      }
    }
  }

  // Hide assets only after complete error-free walk, and only if we saw at least one asset
  if (walkComplete && seenAssets.size > 0) {
    stats.done = true;
    const seenArray = Array.from(seenAssets);
    await sql`
      UPDATE page_assets
      SET hidden = true
      WHERE source = 'remarkable' AND NOT hidden AND id <> ALL(${seenArray})
    `;
  }

  return Response.json(stats);
}
