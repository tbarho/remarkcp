import { createHash, randomUUID } from "node:crypto";
import { del, put } from "@vercel/blob";
import postgres from "postgres";
import type { TextLayer } from "./prepare";

export type Sql = postgres.Sql;

export type VersionState = { restricted: boolean; hasOcr: boolean };

export type VersionRef = {
  assetId: string;
  notebookId: string;
  sha256: string;
  // Cloud entry hash the bytes were fetched under; normally equal to sha256.
  entryHash: string;
};

export type EmbeddedLayer = TextLayer & { embedding: number[] | null };

export function hashRmBytes(rmBytes: Uint8Array): string {
  return createHash("sha256").update(rmBytes).digest("hex");
}

let sqlInstance: Sql | null = null;

export function getSql(): Sql | null {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  if (!sqlInstance) {
    const host = new URL(url).hostname;
    const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
    sqlInstance = postgres(url, {
      max: 3,
      prepare: false,
      ssl: local ? false : "verify-full",
    });
  }
  return sqlInstance;
}

function blobEnabled(): boolean {
  return Boolean(process.env.BLOB_STORE_ID);
}

export async function schemaReady(sql: Sql): Promise<boolean> {
  const [row] = await sql<{ ready: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'page_versions' AND column_name = 'entry_hash'
    ) AS ready
  `;
  return row.ready;
}

// Keyed by `${assetId}:${hash}` for both sha256 and entry_hash.
export async function loadVersions(sql: Sql): Promise<Map<string, VersionState>> {
  const rows = await sql<
    { asset_id: string; sha256: string; entry_hash: string | null; restricted: boolean; has_ocr: boolean }[]
  >`
    SELECT v.asset_id, v.sha256, v.entry_hash, v.restricted,
      EXISTS (
        SELECT 1 FROM page_text_layers l
        WHERE l.version_id = v.id AND l.provenance = 'ocr'
      ) AS has_ocr
    FROM page_versions v
  `;
  const map = new Map<string, VersionState>();
  for (const row of rows) {
    const state = { restricted: row.restricted, hasOcr: row.has_ocr };
    map.set(`${row.asset_id}:${row.sha256}`, state);
    if (row.entry_hash) map.set(`${row.asset_id}:${row.entry_hash}`, state);
  }
  return map;
}

async function putAsset(sql: Sql, assetId: string, notebookId: string): Promise<void> {
  await sql`
    INSERT INTO page_assets (id, source, notebook_id, hidden)
    VALUES (${assetId}, 'remarkable', ${notebookId}, false)
    ON CONFLICT (id) DO UPDATE SET notebook_id = ${notebookId}, hidden = false, updated_at = NOW()
  `;
}

// Clean version. The PNG is uploaded after the row exists, so a lost race never orphans it.
export async function putVersion(
  sql: Sql,
  ref: VersionRef,
  pngBytes: Uint8Array | null,
): Promise<string> {
  await putAsset(sql, ref.assetId, ref.notebookId);
  const [row] = await sql<{ id: string; blob_key: string | null }[]>`
    INSERT INTO page_versions (id, asset_id, sha256, entry_hash)
    VALUES (${randomUUID()}, ${ref.assetId}, ${ref.sha256}, ${ref.entryHash})
    ON CONFLICT (asset_id, sha256) DO UPDATE SET entry_hash = EXCLUDED.entry_hash
    RETURNING id, blob_key
  `;
  if (pngBytes && !row.blob_key && blobEnabled()) {
    const key = `pages/${ref.assetId}/${ref.sha256}.png`;
    await put(key, Buffer.from(pngBytes), {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
    });
    await sql`UPDATE page_versions SET blob_key = ${key} WHERE id = ${row.id}`;
  }
  return row.id;
}

// Restricted version: no text, layers, chunks or PNG. blob_key is cleared only
// once the blob delete succeeds; otherwise retryBlobDeletes picks it up next pass.
export async function restrictVersion(sql: Sql, ref: VersionRef): Promise<void> {
  await putAsset(sql, ref.assetId, ref.notebookId);
  const row = await sql.begin(async (tx) => {
    const [version] = await tx<{ id: string; blob_key: string | null }[]>`
      INSERT INTO page_versions (id, asset_id, sha256, entry_hash, restricted)
      VALUES (${randomUUID()}, ${ref.assetId}, ${ref.sha256}, ${ref.entryHash}, true)
      ON CONFLICT (asset_id, sha256) DO UPDATE SET restricted = true, entry_hash = EXCLUDED.entry_hash
      RETURNING id, blob_key
    `;
    await tx`DELETE FROM page_chunks WHERE version_id = ${version.id}`;
    await tx`DELETE FROM page_text_layers WHERE version_id = ${version.id}`;
    return version;
  });
  if (row.blob_key) await deleteBlob(sql, row.id, row.blob_key);
}

async function deleteBlob(sql: Sql, versionId: string, key: string): Promise<void> {
  try {
    await del(key);
  } catch {
    return;
  }
  await sql`UPDATE page_versions SET blob_key = NULL WHERE id = ${versionId}`;
}

export async function retryBlobDeletes(sql: Sql): Promise<void> {
  const rows = await sql<{ id: string; blob_key: string }[]>`
    SELECT id, blob_key FROM page_versions WHERE restricted AND blob_key IS NOT NULL
  `;
  for (const row of rows) await deleteBlob(sql, row.id, row.blob_key);
}

// Adds only missing provenances; a chunk is written only with the layer that created it.
export async function putLayers(
  sql: Sql,
  versionId: string,
  layers: EmbeddedLayer[],
): Promise<void> {
  await sql.begin(async (tx) => {
    for (const layer of layers) {
      const [inserted] = await tx<{ id: string }[]>`
        INSERT INTO page_text_layers (id, version_id, provenance, text)
        VALUES (${randomUUID()}, ${versionId}, ${layer.provenance}, ${layer.text})
        ON CONFLICT (version_id, provenance) DO NOTHING
        RETURNING id
      `;
      if (!inserted || !layer.text.trim()) continue;
      const embedding = layer.embedding ? JSON.stringify(layer.embedding) : null;
      await tx`
        INSERT INTO page_chunks (id, version_id, layer_id, text, tsvector, embedding)
        VALUES (${randomUUID()}, ${versionId}, ${inserted.id}, ${layer.text},
          to_tsvector('english', ${layer.text}), ${embedding}::vector)
      `;
    }
  });
}

// Seen assets are always made visible. Unseen ones are hidden only after a
// complete, error-free walk.
export async function syncVisibility(
  sql: Sql,
  seen: string[],
  hideUnseen: boolean,
): Promise<void> {
  if (seen.length === 0) return;
  await sql`UPDATE page_assets SET hidden = false WHERE hidden AND id = ANY(${seen})`;
  if (hideUnseen) {
    await sql`
      UPDATE page_assets SET hidden = true, updated_at = NOW()
      WHERE source = 'remarkable' AND NOT hidden AND id <> ALL(${seen})
    `;
  }
}
