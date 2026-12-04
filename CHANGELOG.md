# Changelog

## Unreleased

### Added

- `search_pages` MCP tool: search handwriting and typed text in notebook pages via keyword + vector (RRF) or keyword only. Returns notebook id, page id, provenance, and snippet.
- Ingest endpoint at `/api/index` (POST, bearer auth): OCR pages with Gemini Flash, embed chunks with text-embedding-3-small via Vercel AI Gateway, persist to Postgres + Vercel Blob. Schema is applied automatically on first call (checks for existing tables first). Supports firmware 3.0+ cPages format, skips trashed documents, tracks walk completion to avoid hiding pages on partial walks.
- Page index for OCR and search of handwritten content. Includes SQL migration (inlined as constant with idempotency checks), ingest module with Postgres and Vercel Blob storage, keyword + vector search with RRF, credential screening, and comprehensive tests.

### Fixed

- `read_document` and `render_page` find notebook ink at `<documentUuid>/<pageUuid>.rm`, not only a bare `<pageUuid>.rm`.
- Per-document file indexes use `rm-filename: <id>.docSchema`; the live API returns 400 for `index`.
- CRDT text order expands runs to per-character ids and sorts with left and right ids.
- `.rm` expand refuses more than 1,000,000 characters so a huge `deleted_length` cannot allocate unbounded objects.

### Added

- Deploy to Vercel button in README for self-service deployment.
- `render_page` tool: PNG of one notebook page of ink, or PDF/EPUB annotation strokes on white.
- `read_document` tool and a built-in `.rm` v6 parser for typed text and highlights. PDF text via unpdf; EPUB text extraction is unsupported.
- `list_documents` and `search_documents` tools for folder listing and name search.
- Read-only reMarkable cloud sync client, `pnpm register` for a device token, and `status` reporting `remarkableConnected`.
- Minimal Next.js App Router app with a Streamable HTTP MCP endpoint at `/mcp`.
- Bearer authentication for every `/mcp` request using `REMARKCP_AUTH_SECRET`.
- `status` tool that reports server name, version, `readOnly: true`, and whether `REMARKABLE_TOKEN` is configured.
