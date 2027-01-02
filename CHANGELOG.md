# Changelog

## Unreleased

### Fixed

- `render_page` now works on a PDF not yet opened on the tablet (no page ids): page count and background come from the PDF, as in `read_document`.
- `append_pdf_page` now advances `cPages.original` and `originalPageCount` (and checks them on read-back), so the tablet does not duplicate the appended pages on sync.
- `append_pdf_page` also appends to a PDF the tablet has opened and synced back with a `content.pages` id list (and optional `redirectionPageMap`) instead of `cPages`; a list that does not match the PDF is still refused before any backup.
- Stroke writes (`write_page_strokes`) refuse a page that would end up with more than 5000 strokes, before any backup or write.

### Added

- `appendNotebooks` scoped token field (read in scope notebooks, append only to listed ones) and one env var per scoped token, `REMARKCP_SCOPED_TOKEN_<NAME>`, so adding a token no longer rewrites the others. Deploy this code before using either.
- `append_pdf_page` tool, `allowAppend` scoped token permission and `REMARKCP_APPEND_IDS`: add a last page to one rolling PDF document without touching older pages or ink, independent of writes and `REMARKCP_STROKE_WRITE_IDS`. Deploy this code before adding `allowAppend` to `REMARKCP_SCOPED_TOKENS`.
- Scoped MCP tokens: `REMARKCP_SCOPED_TOKENS` gives another agent a bearer token limited to listed notebooks and folders (read only unless `allowWrites`), a bad config ignores scoped tokens and master keeps working, plus one `mcp_tool` audit log line per tool call.
- `add_image_page` tool: saves a PNG as its own new one page PDF document (not drawn into a notebook; `expectedPageCount` is accepted and ignored).
- Agent skills in `skills/`: `remarkable-find`, `remarkable-print`, `remarkable-page-to-printable` and `remarkable-agent-write`, plain Markdown any MCP client agent can load.
- `render_page` draws typed text (position, heading, bold, bullet, checkbox and numbered styles from the page's text block) in Liberation Sans under the ink; the page index render stays ink only.
- `read_document` returns handwriting OCR stored by `/api/index` for notebook pages (after typed text, `source: "ocr"`); read only, so unindexed or edited pages return typed text only; the lookup is bounded to 3 s and a failure reports "some pages could not be OCRed".
- Experimental `write_page_strokes`, `backup_document` and `restore_document` tools, for notebooks listed in `REMARKCP_STROKE_WRITE_IDS` only (with `REMARKCP_ENABLE_WRITES=true`). They add text strokes by appending line blocks to the page's existing `.rm` bytes (the page's last ink layer by default, a new `reMarkCP` layer with `layer: "new"`), back up to private Vercel Blob before every attempt, re-read the root and retry up to 3 attempts, verify after the commit and restore the document's line on failure.
- Experimental `write_page_text` tool (same allowlist and safety flow as `write_page_strokes`): appends a native typed-text block (ASCII, up to 1000 characters) to a notebook page that has no typed text, placed in the tablet's text frame below any ink or in a given region; a page that already has a text block, even an empty one, is refused. Placement on devices is unproven.
- Image-only PDF pages are OCRed (render with PDF background plus ink, `google/gemini-2.5-flash`) by `read_document` and `/api/index`, stored in the page index keyed by the render's SHA-256 (searchable through `search_pages`; PDF pages with a text layer are indexed as native text) and marked `source: "ocr"` in `read_document`.
- `render_page` draws the PDF page under the ink for PDF documents; `read_document` and `render_page` open source PDFs up to 200 MB (was 50 MB) and report `file too large` past the cap.
- `render_page` output PNGs are at most 2400 px wide (pages with an extreme aspect ratio report `unavailable`), and ink outside a PDF page is no longer cut off; EPUB pages say book text is not included. Stray far-out ink is clipped and render failures are logged.
- `create_folder`, `upload_document` (markdown, HTML, PDF, EPUB), and `move_document` write tools, off unless `REMARKCP_ENABLE_WRITES=true`; `status` reports `writesEnabled`. Writes fail closed on any index line they cannot parse strictly and refuse targets inside trash.
- Write tools accept per-document v4 indexes (`0:<id>:N:S` header) and keep a moved document's index schema.
- `search_pages` MCP tool: keyword plus vector (RRF) search over OCR and typed page text, one hit per page; `status` reports `pageSearchAvailable` once the schema is applied.
- `POST /api/index`: resumable OCR and embedding ingest of notebook pages into Postgres and Vercel Blob; apply `lib/page-index/schema.sql` first. Pages whose text looks like a credential (passwords, PINs, wifi keys, tokens, card numbers) are never stored.
- `read_document`, `render_page` and `/api/index` read handwriting from firmware 1.x and 2.x notebooks (`.lines` v3 and v5 pages); v5 strokes render at their drawn position.
- `/api/index` marks pages that always fail (unparseable, oversize, or rejected by the model 3 times) as unsupported, retries missing embeddings, and uses a self-expiring lease.

### Fixed

- `restore_document` refuses with `backup incomplete`, committing nothing, when a file the backed-up document line needs is neither in the backup nor intact in the cloud.
- PDF pages with ink are OCRed once more after this change: their page index key is the hash of the render, which the new pen widths change.
- Rendered pen widths follow the rmc formulas and no longer count the selected size twice: a fineliner stroke of point width 16 and thickness 2 draws 3.6 wide (was 14.4), a ballpoint at thickness 2.38 about 4.1 (was 8.3); pencil and marker use pressure, tilt and speed, and `write_page_strokes` placement pads shrink with them.
- `write_page_strokes` no longer refuses pages whose author block lacks the notebook's first content uuid: it falls back to the author of the page's highest line id (PR 210 allocate_ids restricted to line item ids, plus a registered-author check), requires it to be >= 1 and registered when an author block exists, and reports `authorSource` (`content` or `lines`). The refusal adds counts and flags only.
- `/api/index` frees pdf.js pages after use and stops a pass after 40 PDF pages (scanned PDFs ran out of memory), renews a 2 minute lease before every page (a killed pass no longer blocks for 6 minutes), logs every failed page as `index_page_failed` and marks pages that fail 3 times with a page-specific error unsupported so limited batches reach PDFs (cloud, download, model, Blob/Postgres and render errors are not counted; a PDF that cannot be opened is skipped for the pass; `scripts/reset-unsupported.sql` has an opt-in block to retry pages counted by mistake); a counted or model failure no longer hides a page's earlier text, and a pass that loses its lease returns 409.
- Rendered pages and OCR now show dots, full stops and decimal points (one-point strokes).
- `/api/index` logs one JSON `console.warn` line (ids, hashes, sizes, reason code, `.rm` header version; no page text) per page it marks unsupported or restricted; `scripts/reset-unsupported.sql` clears single-failure unsupported marks so those pages are retried.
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
