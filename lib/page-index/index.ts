import { createHash, randomUUID } from "node:crypto";
import { parseRm, strokesToSvg } from "../rm";
import { svgToPng } from "../rm/png";
import postgres from "postgres";

export class PageIndexError extends Error {
  constructor(
    readonly code: "unavailable" | "restricted" | "already_indexed" | "unconfigured",
    message = code,
  ) {
    super(message);
    this.name = "PageIndexError";
  }
}

export type PageVersion = {
  assetId: string;
  sha256: string;
  pngBytes: Uint8Array | null;
  nativeText: string;
  restricted: boolean;
};

export type TextLayer = {
  provenance: "native" | "ocr" | "vision" | "vision_summary";
  text: string;
};

export type IngestResult = {
  version: PageVersion;
  layers: TextLayer[];
  needsModel: boolean;
};

export type PageStore = {
  hasVersion(assetId: string, sha256: string): Promise<boolean>;
  putAsset(assetId: string, notebookId: string): Promise<void>;
  putVersion(
    assetId: string,
    sha256: string,
    pngBytes: Uint8Array | null,
    restricted: boolean,
  ): Promise<string>;
  putLayers(
    versionId: string,
    layers: TextLayer[],
    embedFn?: (text: string) => Promise<number[] | null>,
  ): Promise<void>;
  hideAsset(assetId: string): Promise<void>;
  searchText(
    query: string,
    limit: number,
    embedFn?: (text: string) => Promise<number[] | null>,
  ): Promise<
    Array<{
      assetId: string;
      notebookId: string;
      text: string;
      provenance: string;
    }>
  >;
  deleteBlob?(key: string): Promise<void>;
};

const CRED_PATTERNS = [
  /(?:password|passwd|pwd|token|secret|api[_-]?key)\s*[:=]\s*\S+/i,
  /\b(?:bearer|sk-)[a-z0-9_-]{20,}\b/i,
  /\b[0-9]{13,19}\b/,
  /\b[0-9]{3}[- ][0-9]{2}[- ][0-9]{4}\b/,
];

function hasCredentials(text: string): boolean {
  return CRED_PATTERNS.some((pattern) => pattern.test(text));
}

export function hashRmBytes(rmBytes: Uint8Array): string {
  return createHash("sha256").update(rmBytes).digest("hex");
}

export async function ingestPage(
  rmBytes: Uint8Array,
  assetId: string,
  notebookId: string,
  store: PageStore,
): Promise<IngestResult> {
  const sha256 = hashRmBytes(rmBytes);

  await store.putAsset(assetId, notebookId);

  if (await store.hasVersion(assetId, sha256)) {
    throw new PageIndexError("already_indexed");
  }

  const parsed = parseRm(rmBytes);
  const nativeText = parsed.text;

  if (hasCredentials(nativeText)) {
    return {
      version: { assetId, sha256, pngBytes: null, nativeText: "", restricted: true },
      layers: [],
      needsModel: false,
    };
  }

  const svg = strokesToSvg(parsed.strokes);
  const pngBytes = await svgToPng(svg);

  return {
    version: { assetId, sha256, pngBytes, nativeText, restricted: false },
    layers: [{ provenance: "native", text: nativeText }],
    needsModel: true,
  };
}

export async function addOcrLayers(
  result: IngestResult,
  ocrFn: (pngBytes: Uint8Array) => Promise<{ ocr: string; summary?: string }>,
): Promise<IngestResult> {
  if (!result.needsModel || result.version.restricted || !result.version.pngBytes) {
    return result;
  }

  try {
    const { ocr, summary } = await ocrFn(result.version.pngBytes);

    const allText = [ocr, summary].filter(Boolean).join(" ");
    if (hasCredentials(allText)) {
      return {
        ...result,
        version: { ...result.version, pngBytes: null, nativeText: "", restricted: true },
        layers: [],
        needsModel: false,
      };
    }

    const layers: TextLayer[] = [
      ...result.layers,
      { provenance: "ocr", text: ocr },
    ];

    if (summary) {
      layers.push({ provenance: "vision_summary", text: summary });
    }

    return { ...result, layers, needsModel: false };
  } catch {
    return { ...result, version: { ...result.version, pngBytes: null } };
  }
}

export async function persistVersion(
  result: IngestResult,
  store: PageStore,
  embedFn?: (text: string) => Promise<number[] | null>,
): Promise<void> {
  const pngBytes = result.needsModel ? null : result.version.pngBytes;
  const versionId = await store.putVersion(
    result.version.assetId,
    result.version.sha256,
    pngBytes,
    result.version.restricted,
  );

  if (result.layers.length > 0) {
    await store.putLayers(versionId, result.layers, embedFn);
  }
}

let sqlInstance: ReturnType<typeof postgres> | null = null;

export function getSqlInstance(): ReturnType<typeof postgres> | null {
  return sqlInstance;
}

export function createPostgresStore(): PageStore | null {
  if (!process.env.DATABASE_URL) return null;

  if (!sqlInstance) {
    const hostname = new URL(process.env.DATABASE_URL).hostname;
    const isLocalhost = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";

    sqlInstance = postgres(process.env.DATABASE_URL, {
      max: 3,
      prepare: false,
      ssl: isLocalhost ? false : "verify-full",
    });
  }

  const sql = sqlInstance;

  const blob = process.env.BLOB_STORE_ID
    ? // eslint-disable-next-line @typescript-eslint/no-require-imports
      (require("@vercel/blob") as {
        put: (key: string, data: Uint8Array, options: { access: string; addRandomSuffix?: boolean; allowOverwrite?: boolean }) => Promise<{ url: string }>;
        del: (key: string) => Promise<void>;
      })
    : null;

  return {
    async hasVersion(assetId: string, sha256: string): Promise<boolean> {
      const result = await sql`
        SELECT 1 FROM page_versions
        WHERE asset_id = ${assetId} AND sha256 = ${sha256}
        LIMIT 1
      `;
      return result.length > 0;
    },

    async putAsset(assetId: string, notebookId: string): Promise<void> {
      await sql`
        INSERT INTO page_assets (id, source, notebook_id, hidden)
        VALUES (${assetId}, 'remarkable', ${notebookId}, false)
        ON CONFLICT (id) DO UPDATE SET notebook_id = ${notebookId}, hidden = false
      `;
    },

    async putVersion(
      assetId: string,
      sha256: string,
      pngBytes: Uint8Array | null,
      restricted: boolean,
    ): Promise<string> {
      return await sql.begin(async (tx) => {
        const existing = await tx`
          SELECT id, restricted, blob_key FROM page_versions
          WHERE asset_id = ${assetId} AND sha256 = ${sha256}
          LIMIT 1
        `;

        if (existing.length > 0) {
          const versionId = String(existing[0].id);
          const wasRestricted = Boolean(existing[0].restricted);

          if (restricted && !wasRestricted) {
            await tx`DELETE FROM page_chunks WHERE version_id = ${versionId}`;
            await tx`DELETE FROM page_text_layers WHERE version_id = ${versionId}`;

            const oldBlobKey = existing[0].blob_key;
            if (oldBlobKey && blob) {
              try {
                await blob.del(String(oldBlobKey));
              } catch {
                // blob delete failure is not fatal
              }
            }

            await tx`UPDATE page_versions SET restricted = true, blob_key = NULL WHERE id = ${versionId}`;
          }

          return versionId;
        }

        let blobKey: string | null = null;
        if (pngBytes && !restricted && blob) {
          const key = `pages/${assetId}/${sha256}.png`;
          await blob.put(key, pngBytes, { access: "private", addRandomSuffix: false, allowOverwrite: true });
          blobKey = key;
        }

        const result = await tx`
          INSERT INTO page_versions (id, asset_id, sha256, blob_key, restricted)
          VALUES (${randomUUID()}, ${assetId}, ${sha256}, ${blobKey}, ${restricted})
          RETURNING id
        `;
        return String(result[0]?.id ?? "");
      });
    },

    async putLayers(
      versionId: string,
      layers: TextLayer[],
      embedFn?: (text: string) => Promise<number[] | null>,
    ): Promise<void> {
      await sql.begin(async (tx) => {
        const existing = await tx`
          SELECT provenance FROM page_text_layers WHERE version_id = ${versionId}
        `;
        const existingProvenances = new Set(existing.map((r: Record<string, unknown>) => String(r.provenance)));

        for (const layer of layers) {
          if (existingProvenances.has(layer.provenance)) continue;

          const layerId = randomUUID();
          await tx`
            INSERT INTO page_text_layers (id, version_id, provenance, text)
            VALUES (${layerId}, ${versionId}, ${layer.provenance}, ${layer.text})
          `;

          const chunkId = randomUUID();
          let embedding: number[] | null = null;
          if (embedFn) {
            try {
              embedding = await embedFn(layer.text);
            } catch {
              // embedding failure is not fatal
            }
          }

          if (embedding && embedding.length === 1536) {
            await tx`
              INSERT INTO page_chunks (id, version_id, layer_id, text, tsvector, embedding)
              VALUES (${chunkId}, ${versionId}, ${layerId}, ${layer.text}, to_tsvector('english', ${layer.text}), ${JSON.stringify(embedding)}::vector)
            `;
          } else {
            await tx`
              INSERT INTO page_chunks (id, version_id, layer_id, text, tsvector)
              VALUES (${chunkId}, ${versionId}, ${layerId}, ${layer.text}, to_tsvector('english', ${layer.text}))
            `;
          }
        }
      });
    },

    async hideAsset(assetId: string): Promise<void> {
      await sql`UPDATE page_assets SET hidden = true WHERE id = ${assetId}`;
    },

    async searchText(
      query: string,
      limit: number,
      embedFn?: (text: string) => Promise<number[] | null>,
    ): Promise<
      Array<{
        assetId: string;
        notebookId: string;
        text: string;
        provenance: string;
      }>
    > {
      const embedding = embedFn ? await embedFn(query) : null;

      if (!embedding || embedding.length !== 1536) {
        const result = await sql`
          WITH latest_versions AS (
            SELECT DISTINCT ON (v.asset_id)
              v.id,
              v.asset_id,
              v.restricted
            FROM page_versions v
            ORDER BY v.asset_id, v.created_at DESC
          )
          SELECT
            a.id as asset_id,
            a.notebook_id,
            l.text,
            l.provenance,
            ts_rank(c.tsvector, plainto_tsquery('english', ${query})) as rank
          FROM page_chunks c
          JOIN page_text_layers l ON l.id = c.layer_id
          JOIN latest_versions v ON v.id = c.version_id
          JOIN page_assets a ON a.id = v.asset_id
          WHERE c.tsvector @@ plainto_tsquery('english', ${query})
            AND NOT a.hidden
            AND NOT v.restricted
          ORDER BY rank DESC
          LIMIT ${limit}
        `;
        return result.map((row: Record<string, unknown>) => ({
          assetId: String(row.asset_id),
          notebookId: String(row.notebook_id),
          text: String(row.text),
          provenance: String(row.provenance),
        }));
      }

      // RRF: merge keyword and vector ranks with k=60
      const result = await sql`
        WITH latest_versions AS (
          SELECT DISTINCT ON (v.asset_id)
            v.id,
            v.asset_id,
            v.restricted
          FROM page_versions v
          ORDER BY v.asset_id, v.created_at DESC
        ),
        keyword_ranked AS (
          SELECT
            c.id as chunk_id,
            ROW_NUMBER() OVER (ORDER BY ts_rank(c.tsvector, plainto_tsquery('english', ${query})) DESC) as rank
          FROM page_chunks c
          JOIN latest_versions v ON v.id = c.version_id
          JOIN page_assets a ON a.id = v.asset_id
          WHERE c.tsvector @@ plainto_tsquery('english', ${query})
            AND NOT a.hidden
            AND NOT v.restricted
        ),
        vector_ranked AS (
          SELECT
            c.id as chunk_id,
            ROW_NUMBER() OVER (ORDER BY c.embedding <=> ${JSON.stringify(embedding)}::vector) as rank
          FROM page_chunks c
          JOIN latest_versions v ON v.id = c.version_id
          JOIN page_assets a ON a.id = v.asset_id
          WHERE c.embedding IS NOT NULL
            AND NOT a.hidden
            AND NOT v.restricted
        )
        SELECT
          a.id as asset_id,
          a.notebook_id,
          l.text,
          l.provenance,
          COALESCE(1.0 / (60 + k.rank), 0) + COALESCE(1.0 / (60 + v.rank), 0) as rrf_score
        FROM page_chunks c
        JOIN page_text_layers l ON l.id = c.layer_id
        JOIN latest_versions lv ON lv.id = c.version_id
        JOIN page_assets a ON a.id = lv.asset_id
        LEFT JOIN keyword_ranked k ON k.chunk_id = c.id
        LEFT JOIN vector_ranked v ON v.chunk_id = c.id
        WHERE (k.rank IS NOT NULL OR v.rank IS NOT NULL)
          AND NOT a.hidden
          AND NOT lv.restricted
        ORDER BY rrf_score DESC
        LIMIT ${limit}
      `;
      return result.map((row: Record<string, unknown>) => ({
        assetId: String(row.asset_id),
        notebookId: String(row.notebook_id),
        text: String(row.text),
        provenance: String(row.provenance),
      }));
    },

    async deleteBlob(key: string): Promise<void> {
      if (blob) {
        await blob.del(key);
      }
    },
  };
}
