import { createHash, randomUUID } from "node:crypto";
import { parseRm, strokesToSvg } from "../rm";
import { svgToPng } from "../rm/png";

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
  putLayers(versionId: string, layers: TextLayer[]): Promise<void>;
  hideAsset(assetId: string): Promise<void>;
  searchText(query: string, limit: number): Promise<
    Array<{
      assetId: string;
      notebookId: string;
      text: string;
      provenance: string;
    }>
  >;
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
  if (await store.hasVersion(assetId, sha256)) {
    throw new PageIndexError("already_indexed");
  }

  await store.putAsset(assetId, notebookId);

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

    if (hasCredentials(ocr)) {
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
    return result;
  }
}

export async function persistVersion(
  result: IngestResult,
  store: PageStore,
): Promise<void> {
  const versionId = await store.putVersion(
    result.version.assetId,
    result.version.sha256,
    result.version.pngBytes,
    result.version.restricted,
  );

  if (result.layers.length > 0) {
    await store.putLayers(versionId, result.layers);
  }
}

export function createPostgresStore(): PageStore | null {
  if (!process.env.DATABASE_URL) return null;

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const postgres = (require("postgres") as { default: typeof import("postgres").default }).default;
  const sql = postgres(process.env.DATABASE_URL);

  const { put } = process.env.BLOB_STORE_ID
    ? // eslint-disable-next-line @typescript-eslint/no-require-imports
      (require("@vercel/blob") as {
        put: (key: string, data: Uint8Array, options: { access: string }) => Promise<{ url: string }>;
      })
    : { put: null };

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
      let blobKey: string | null = null;
      if (pngBytes && !restricted && put) {
        const key = `pages/${assetId}/${sha256}.png`;
        await put(key, pngBytes, { access: "private" });
        blobKey = key;
      }

      const result = await sql`
        INSERT INTO page_versions (id, asset_id, sha256, blob_key, restricted)
        VALUES (${randomUUID()}, ${assetId}, ${sha256}, ${blobKey}, ${restricted})
        ON CONFLICT (asset_id, sha256) DO UPDATE SET restricted = ${restricted}
        RETURNING id
      `;
      return String(result[0]?.id ?? "");
    },

    async putLayers(versionId: string, layers: TextLayer[]): Promise<void> {
      const existing = await sql`
        SELECT 1 FROM page_text_layers WHERE version_id = ${versionId} LIMIT 1
      `;
      if (existing.length > 0) return;

      for (const layer of layers) {
        const layerId = randomUUID();
        await sql`
          INSERT INTO page_text_layers (id, version_id, provenance, text)
          VALUES (${layerId}, ${versionId}, ${layer.provenance}, ${layer.text})
        `;

        const chunkId = randomUUID();
        await sql`
          INSERT INTO page_chunks (id, version_id, layer_id, text, tsvector)
          VALUES (${chunkId}, ${versionId}, ${layerId}, ${layer.text}, to_tsvector('english', ${layer.text}))
        `;
      }
    },

    async hideAsset(assetId: string): Promise<void> {
      await sql`UPDATE page_assets SET hidden = true WHERE id = ${assetId}`;
    },

    async searchText(
      query: string,
      limit: number,
    ): Promise<
      Array<{
        assetId: string;
        notebookId: string;
        text: string;
        provenance: string;
      }>
    > {
      const result = await sql`
        SELECT DISTINCT ON (a.id)
          a.id as asset_id,
          a.notebook_id,
          l.text,
          l.provenance
        FROM page_chunks c
        JOIN page_text_layers l ON l.id = c.layer_id
        JOIN page_versions v ON v.id = c.version_id
        JOIN page_assets a ON a.id = v.asset_id
        WHERE c.tsvector @@ plainto_tsquery('english', ${query})
          AND NOT a.hidden
          AND NOT v.restricted
        ORDER BY a.id, v.created_at DESC
        LIMIT ${limit}
      `;
      return result.map((row: Record<string, unknown>) => ({
        assetId: String(row.asset_id),
        notebookId: String(row.notebook_id),
        text: String(row.text),
        provenance: String(row.provenance),
      }));
    },
  };
}
