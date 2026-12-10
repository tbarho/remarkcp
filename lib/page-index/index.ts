import { createHash, randomUUID } from "node:crypto";
import { del, put } from "@vercel/blob";
import postgres from "postgres";
import type { TextLayer } from "./prepare";

export type Sql = postgres.Sql;

export type VersionState = {
  id: string;
  restricted: boolean;
  unsupported: boolean;
  hasOcr: boolean;
  // any text layer (native or ocr)
  hasText: boolean;
};

// Model rejections of one version before it is marked unsupported.
export const MAX_FAILURES = 3;
// A pass renews the lease around every page, so a killed instance frees it within this
// time; it must outlast the longest gap between renewals (one download plus OCR).
const LEASE = "2 minutes";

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

const BLOB_TIMEOUT_MS = 10_000;

function blobEnabled(): boolean {
  return Boolean(process.env.BLOB_STORE_ID);
}

// Checks objects from the end of schema.sql, so a partly applied file reads as missing.
export async function schemaReady(sql: Sql): Promise<boolean> {
  const [row] = await sql<{ ready: boolean }[]>`
    SELECT to_regclass('uq_page_chunks_layer') IS NOT NULL
      AND to_regclass('index_lease') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'page_assets' AND column_name = 'current_version_id'
      ) AS ready
  `;
  return row.ready;
}

// One pass at a time. Returns false while another unexpired lease is held.
// The holder keeps it alive with renewLease.
export async function acquireLease(sql: Sql, holder: string): Promise<boolean> {
  const rows = await sql`
    INSERT INTO index_lease (id, holder, expires_at)
    VALUES (1, ${holder}, NOW() + ${LEASE}::interval)
    ON CONFLICT (id) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
    WHERE index_lease.expires_at < NOW()
    RETURNING holder
  `;
  return rows.length === 1;
}

// Pushes the expiry out again. false: the lease was lost (expired and taken by another pass).
export async function renewLease(sql: Sql, holder: string): Promise<boolean> {
  const rows = await sql`
    UPDATE index_lease SET expires_at = NOW() + ${LEASE}::interval WHERE holder = ${holder} RETURNING id
  `;
  return rows.length === 1;
}

export async function releaseLease(sql: Sql, holder: string): Promise<void> {
  await sql`DELETE FROM index_lease WHERE holder = ${holder}`;
}

// Keyed by `${assetId}:${hash}` for both sha256 and entry_hash.
export async function loadVersions(sql: Sql): Promise<Map<string, VersionState>> {
  const rows = await sql<
    {
      id: string;
      asset_id: string;
      sha256: string;
      entry_hash: string | null;
      restricted: boolean;
      unsupported: boolean;
      has_ocr: boolean;
      has_text: boolean;
    }[]
  >`
    SELECT v.id, v.asset_id, v.sha256, v.entry_hash, v.restricted, v.unsupported,
      EXISTS (
        SELECT 1 FROM page_text_layers l
        WHERE l.version_id = v.id AND l.provenance = 'ocr'
      ) AS has_ocr,
      EXISTS (SELECT 1 FROM page_text_layers l WHERE l.version_id = v.id) AS has_text
    FROM page_versions v
  `;
  const states = rows.map((row) => ({
    row,
    state: {
      id: row.id,
      restricted: row.restricted,
      unsupported: row.unsupported,
      hasOcr: row.has_ocr,
      hasText: row.has_text,
    },
  }));
  const map = new Map<string, VersionState>();
  for (const { row, state } of states) map.set(`${row.asset_id}:${row.sha256}`, state);
  // An entry hash alias never displaces a version that settled the page (text, restricted,
  // unsupported): a failed attempt is recorded under the input key, and a later success of
  // the same input has its own sha256 but the same entry hash.
  const settled = (v: VersionState) => v.restricted || v.unsupported || v.hasText;
  for (const { row, state } of states) {
    if (!row.entry_hash) continue;
    const key = `${row.asset_id}:${row.entry_hash}`;
    const existing = map.get(key);
    if (!existing || (!settled(existing) && settled(state))) map.set(key, state);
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
  await setCurrent(sql, [[ref.assetId, row.id]]);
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
    await dropText(tx, version.id);
    return version;
  });
  await setCurrent(sql, [[ref.assetId, row.id]]);
  if (row.blob_key) await deleteBlob(sql, row.id, row.blob_key);
}

// Records a failure of a version that will fail again. permanent (unparseable or
// too large) marks it unsupported at once; a model rejection only after
// MAX_FAILURES. Unsupported versions keep no text or PNG and are never retried.
// Returns whether the version is now unsupported.
export async function failVersion(
  sql: Sql,
  ref: VersionRef,
  permanent: boolean,
): Promise<boolean> {
  await putAsset(sql, ref.assetId, ref.notebookId);
  const row = await sql.begin(async (tx) => {
    const [version] = await tx<{ id: string; blob_key: string | null; unsupported: boolean }[]>`
      INSERT INTO page_versions (id, asset_id, sha256, entry_hash, failures, unsupported)
      VALUES (${randomUUID()}, ${ref.assetId}, ${ref.sha256}, ${ref.entryHash}, 1, ${permanent})
      ON CONFLICT (asset_id, sha256) DO UPDATE SET
        failures = page_versions.failures + 1,
        unsupported = page_versions.unsupported OR EXCLUDED.unsupported
          OR page_versions.failures + 1 >= ${MAX_FAILURES},
        entry_hash = EXCLUDED.entry_hash
      RETURNING id, blob_key, unsupported
    `;
    if (version.unsupported) await dropText(tx, version.id);
    return version;
  });
  // A failed attempt must not hide the page's earlier text; only an unsupported page stops showing it.
  if (row.unsupported) await setCurrent(sql, [[ref.assetId, row.id]]);
  if (row.unsupported && row.blob_key) await deleteBlob(sql, row.id, row.blob_key);
  return row.unsupported;
}

async function dropText(tx: postgres.TransactionSql, versionId: string): Promise<void> {
  await tx`DELETE FROM page_chunks WHERE version_id = ${versionId}`;
  await tx`DELETE FROM page_text_layers WHERE version_id = ${versionId}`;
}

// Points each asset at the version the cloud lists now, so an A->B->A edit
// serves A again. pairs: [assetId, versionId].
export async function setCurrent(sql: Sql, pairs: [string, string][]): Promise<void> {
  if (pairs.length === 0) return;
  await sql`
    UPDATE page_assets a SET current_version_id = p.version_id
    FROM (SELECT * FROM unnest(${pairs.map((p) => p[0])}::text[], ${pairs.map((p) => p[1])}::text[])
      AS t(asset_id, version_id)) p
    WHERE a.id = p.asset_id AND a.current_version_id IS DISTINCT FROM p.version_id
  `;
}

async function deleteBlob(
  sql: Sql,
  versionId: string,
  key: string,
  signal = AbortSignal.timeout(BLOB_TIMEOUT_MS),
): Promise<void> {
  try {
    await del(key, { abortSignal: signal });
  } catch {
    return;
  }
  await sql`UPDATE page_versions SET blob_key = NULL WHERE id = ${versionId}`;
}

// At most limit deletes, stopping when signal aborts; the rest wait for the next pass.
export async function retryBlobDeletes(sql: Sql, limit: number, signal: AbortSignal): Promise<void> {
  const rows = await sql<{ id: string; blob_key: string }[]>`
    SELECT id, blob_key FROM page_versions
    WHERE (restricted OR unsupported) AND blob_key IS NOT NULL
    ORDER BY id LIMIT ${limit}
  `;
  for (const row of rows) {
    if (signal.aborted) return;
    await deleteBlob(sql, row.id, row.blob_key, signal);
  }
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

// Chunks stored without a vector because embedding failed or timed out.
// Only searchable chunks (current version, visible asset) are backfilled or counted.
export async function unembeddedChunks(
  sql: Sql,
  limit: number,
): Promise<{ id: string; text: string }[]> {
  return sql<{ id: string; text: string }[]>`
    SELECT c.id, c.text FROM page_chunks c
    JOIN page_assets a ON a.current_version_id = c.version_id AND NOT a.hidden
    WHERE c.embedding IS NULL ORDER BY c.created_at, c.id LIMIT ${limit}
  `;
}

export async function setEmbedding(sql: Sql, chunkId: string, embedding: number[]): Promise<void> {
  await sql`UPDATE page_chunks SET embedding = ${JSON.stringify(embedding)}::vector WHERE id = ${chunkId}`;
}

export async function countUnembedded(sql: Sql): Promise<number> {
  const [row] = await sql<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM page_chunks c
    JOIN page_assets a ON a.current_version_id = c.version_id AND NOT a.hidden
    WHERE c.embedding IS NULL
  `;
  return row.n;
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

// Stored ocr layer text per asset id for the exact page bytes given (sha256 per asset).
// Restricted versions have no text. Read only. Ignores page_assets.hidden (unlike search_pages):
// the caller named the document, and the sha256 match proves the text is current.
export async function storedOcr(
  sql: Sql,
  pages: { assetId: string; sha256: string }[],
): Promise<Map<string, string>> {
  const rows = await sql<{ asset_id: string; text: string }[]>`
    SELECT v.asset_id, l.text FROM page_versions v
    JOIN page_text_layers l ON l.version_id = v.id AND l.provenance = 'ocr'
    JOIN unnest(${pages.map((p) => p.assetId)}::text[], ${pages.map((p) => p.sha256)}::text[])
      AS want(asset_id, sha256) ON want.asset_id = v.asset_id AND want.sha256 = v.sha256
    WHERE NOT v.restricted
  `;
  return new Map(rows.map((row) => [row.asset_id, row.text]));
}
