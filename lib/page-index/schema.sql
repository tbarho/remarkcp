-- Page index for OCR and search of reMarkable page content.
-- Idempotent migration: apply with `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f lib/page-index/schema.sql`.
-- /api/index does not run DDL; it returns 503 until this has been applied.

CREATE EXTENSION IF NOT EXISTS vector;

-- Assets table: one row per page, keyed by page UUID
CREATE TABLE IF NOT EXISTS page_assets (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT 'remarkable',
  notebook_id TEXT NOT NULL,
  hidden BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_page_assets_notebook ON page_assets(notebook_id) WHERE NOT hidden;

-- Versions table: one row per .rm file hash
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

-- Text layers table: OCR, vision, vision_summary, native
CREATE TABLE IF NOT EXISTS page_text_layers (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES page_versions(id),
  provenance TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK(provenance IN ('native', 'ocr', 'vision', 'vision_summary'))
);

CREATE INDEX IF NOT EXISTS idx_page_text_layers_version ON page_text_layers(version_id);

-- Chunks table: keyword + vector search
CREATE TABLE IF NOT EXISTS page_chunks (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES page_versions(id),
  layer_id TEXT NOT NULL REFERENCES page_text_layers(id),
  text TEXT NOT NULL,
  tsvector tsvector,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_page_chunks_version ON page_chunks(version_id);
CREATE INDEX IF NOT EXISTS idx_page_chunks_layer ON page_chunks(layer_id);
CREATE INDEX IF NOT EXISTS idx_page_chunks_tsvector ON page_chunks USING gin(tsvector);

-- Upgrades for tables created by an earlier version of this file
-- entry_hash: cloud entry hash the version was fetched under, if it differs from sha256
ALTER TABLE page_versions ADD COLUMN IF NOT EXISTS entry_hash TEXT;
ALTER TABLE page_chunks ADD COLUMN IF NOT EXISTS embedding vector(1536);
CREATE UNIQUE INDEX IF NOT EXISTS uq_page_text_layers_version_provenance ON page_text_layers(version_id, provenance);
CREATE UNIQUE INDEX IF NOT EXISTS uq_page_chunks_layer ON page_chunks(layer_id);
CREATE INDEX IF NOT EXISTS idx_page_chunks_embedding ON page_chunks USING hnsw(embedding vector_cosine_ops);
-- failures: model rejections of this version; unsupported: never retried (unparseable,
-- too large, or rejected too often). Stored like restricted: no text or PNG.
ALTER TABLE page_versions ADD COLUMN IF NOT EXISTS failures INT NOT NULL DEFAULT 0;
ALTER TABLE page_versions ADD COLUMN IF NOT EXISTS unsupported BOOLEAN NOT NULL DEFAULT false;
-- current_version_id: version the cloud listed last; search reads only this one.
ALTER TABLE page_assets ADD COLUMN IF NOT EXISTS current_version_id TEXT REFERENCES page_versions(id);
UPDATE page_assets a SET current_version_id = (
  SELECT v.id FROM page_versions v WHERE v.asset_id = a.id ORDER BY v.created_at DESC, v.id LIMIT 1
) WHERE current_version_id IS NULL;

-- OCR cache for image-only PDF pages read through read_document, keyed by the SHA-256 of
-- the rendered PNG (PDF background plus ink). Independent of the page index tables.
-- restricted: the text tripped the credential screen; stored with text ''.
CREATE TABLE IF NOT EXISTS pdf_page_ocr (
  sha256 TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  restricted BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One /api/index pass at a time. A lease row instead of an advisory lock: works
-- through a transaction pooler and expires on its own if the function is killed.
CREATE TABLE IF NOT EXISTS index_lease (
  id INT PRIMARY KEY CHECK (id = 1),
  holder TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
