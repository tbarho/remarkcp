-- Page index for OCR and search of reMarkable page content
-- Enable pgvector extension
CREATE EXTENSION IF NOT EXISTS vector;

-- Assets table: one row per page
CREATE TABLE IF NOT EXISTS page_assets (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT 'remarkable',
  remote_id TEXT NOT NULL,
  notebook_id TEXT NOT NULL,
  page_number INTEGER NOT NULL,
  hidden BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(notebook_id, page_number)
);

CREATE INDEX idx_page_assets_notebook ON page_assets(notebook_id) WHERE NOT hidden;
CREATE INDEX idx_page_assets_remote ON page_assets(remote_id);

-- Versions table: one row per .rm file hash
CREATE TABLE IF NOT EXISTS page_versions (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES page_assets(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  blob_url TEXT,
  restricted BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(asset_id, sha256)
);

CREATE INDEX idx_page_versions_asset ON page_versions(asset_id);
CREATE INDEX idx_page_versions_sha ON page_versions(sha256);

-- Text layers table: OCR, vision, vision_summary, native
CREATE TABLE IF NOT EXISTS page_text_layers (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES page_versions(id) ON DELETE CASCADE,
  provenance TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK(provenance IN ('native', 'ocr', 'vision', 'vision_summary'))
);

CREATE INDEX idx_page_text_layers_version ON page_text_layers(version_id);

-- Chunks table: keyword + vector search
CREATE TABLE IF NOT EXISTS page_chunks (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES page_versions(id) ON DELETE CASCADE,
  layer_id TEXT NOT NULL REFERENCES page_text_layers(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  tsvector tsvector,
  embedding vector(1536),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_page_chunks_version ON page_chunks(version_id);
CREATE INDEX idx_page_chunks_layer ON page_chunks(layer_id);
CREATE INDEX idx_page_chunks_tsvector ON page_chunks USING gin(tsvector);
CREATE INDEX idx_page_chunks_embedding ON page_chunks USING ivfflat(embedding vector_cosine_ops) WITH (lists = 100);
