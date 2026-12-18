# reMarkCP

Hostable, authenticated MCP server for reMarkable tablets. Read only. Deploy it on Vercel and point an MCP client (Claude, Cursor, Grok) at `/mcp`.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Ftbarho%2Fremarkcp&env=REMARKCP_AUTH_SECRET)

## Vercel Deployment

1. Click the Deploy button above. Vercel clones the repository to your GitHub account and creates a new project.
2. Set `REMARKCP_AUTH_SECRET` to a long random string on the Vercel project (Settings > Environment Variables). If the button asked for it, confirm it is set on the project.
3. Redeploy the project so the secret takes effect. Until the secret is set, `/mcp` returns 503. With the secret and no device token, `status` reports `unconfigured`.
4. Clone your new GitHub repo locally, run `pnpm install`, then get a one-time code from https://my.remarkable.com/device/browser/connect and run `pnpm register <code>`. Copy the printed device token.
5. Add the device token to your Vercel project as the `REMARKABLE_TOKEN` environment variable and redeploy.
6. Add the deployment URL to your MCP client config as `https://<your-project>.vercel.app/mcp` with `Authorization: Bearer <REMARKCP_AUTH_SECRET>`.

## Local Setup

1. Copy `.env.example` to `.env.local`.
2. Set `REMARKCP_AUTH_SECRET` to a long random string. Clients send it as `Authorization: Bearer <secret>`.
3. Register a reMarkable device (below) and set `REMARKABLE_TOKEN` to the printed device token.

```bash
pnpm install
pnpm dev
```

The MCP endpoint is `http://localhost:3000/mcp`.

## Register

1. Open https://my.remarkable.com/device/browser/connect and copy the one-time code.
2. Run `pnpm register <code>`.
3. Store the printed value as the `REMARKABLE_TOKEN` secret. The script prints the token once and never writes it to disk.

## Environment variables

| Name | Required | Description |
| --- | --- | --- |
| `REMARKCP_AUTH_SECRET` | Yes | Shared secret for bearer auth. If unset or empty, `/mcp` returns 503. |
| `REMARKABLE_TOKEN` | No | Device token from `pnpm register`. `status` probes the cloud and returns `remarkableConnected` plus a short error class (`unconfigured`, `unauthorized`, or `unavailable`). Never a token or raw response. |
| `DATABASE_URL` | No | Postgres with pgvector. Enables `search_pages` and `POST /api/index`. |
| `BLOB_STORE_ID` | No | When set, `/api/index` stores a private PNG per page in Vercel Blob. |
| `REMARKCP_ENABLE_WRITES` | No | Set to exactly `true` to register the write tools. Off by default. See [Write tools](#write-tools). |
| `REMARKCP_SCOPED_TOKENS` | No | JSON array of `{label, token, notebooks, folders, allowWrites?, allowAppend?, appendNotebooks?}`. Each entry is an extra bearer token for `/mcp` that sees only the listed notebook and folder ids; `appendNotebooks` lists the notebooks it may append to. See [Scoped tokens](#scoped-tokens). Invalid config ignores every scoped token (they get 401); master keeps working. |
| `REMARKCP_SCOPED_TOKEN_<NAME>` | No | One scoped token per variable (`NAME` is letters, digits and `_`), value one JSON object shaped like an array entry. Adding a token touches no other variable. A bad variable disables only that token. See [Scoped tokens](#scoped-tokens). |
| `REMARKCP_STROKE_WRITE_IDS` | No | Comma-separated notebook ids that `write_page_strokes`, `write_page_text`, `backup_document` and `restore_document` may touch, and the id `add_image_page` requires (only checked, never changed). The tools are registered only with `REMARKCP_ENABLE_WRITES=true` and at least one id; any other id is refused. Backups need `BLOB_STORE_ID`. |
| `REMARKCP_APPEND_IDS` | No | Comma-separated ids of PDF documents `append_pdf_page` may add a page to. The tool is registered only when this is not empty; it needs neither `REMARKCP_ENABLE_WRITES` nor `REMARKCP_STROKE_WRITE_IDS` and never enables them. Backups need `BLOB_STORE_ID`. See [Append](#append). |

## Tools

Tools are read only unless `REMARKCP_ENABLE_WRITES=true`. Cloud errors return a short class (`unconfigured`, `unauthorized`, `unavailable`, `not_found`, `ambiguous`, or `invalid_input`), never a token or raw response. `ambiguous` lists colliding folder ids in the message.

- `status`: server name, version, `readOnly`, `writesEnabled`, whether `REMARKABLE_TOKEN` is set, whether the cloud accepted a token exchange, and whether page search is available (`DATABASE_URL` is set and the schema is applied).
- `list_documents`: direct children of a folder. Optional `folder` (a path like `/Work/Meetings` or a folder id; default is the root) and `includeTrash` (default false). Each item has id, name, type (`folder` or `document`), file type (`notebook`, `pdf`, or `epub`), path, and last modified. Folders first, then name.
- `search_documents`: required `query`, matched as a case-insensitive substring of the name. Optional `type` (`folder` or `document`) and `limit` (default 25, max 100). Does not search document content.
- `read_document`: required `id`. Optional `pages` (a range like `1-3`, max 20 pages per call). A cut range sets `truncated` and `nextPage`. Returns page count plus per-page text and highlights. Notebooks use typed text from `.rm` pages, followed by handwriting OCR that `/api/index` stored for the same page version (keyed by the SHA-256 of the `.rm` bytes), marked `source: "ocr"`. This is read only: a page that is not indexed yet, was edited since, or is restricted returns typed text only, as does a read without the database. If the lookup fails or takes over 3 s, typed text is still returned and `message` says some pages could not be OCRed. PDFs add extracted text; a PDF page with no text layer is OCRed lazily (requested pages only, within the 20-page cap) from the rendered page with its PDF background and ink, returned with `source: "ocr"`. That OCR needs `DATABASE_URL` and the page index schema (`lib/page-index/schema.sql`). The text is stored in the page index, keyed by the SHA-256 of the rendered PNG, so it is also searchable and a repeat read costs no model call; credential-looking text is stored as restricted and never returned. Without them, or if OCR fails, the page text stays empty and `message` says some pages could not be OCRed. EPUB text extraction is unsupported; highlights still return.
- `render_page`: required `id` and `page` (1-based). Returns a PNG of the page (max 1200 px tall) as inline image content. Notebooks draw typed text (the page's text frame position and width; heading, bold, bullet, checkbox and numbered styles; Liberation Sans from pdf.js, wrapped by an advance table, so line breaks can differ slightly from the tablet; inline bold and italic are not drawn) under the ink strokes. Pen widths follow rmc's formulas per tool, averaged over each stroke. PDF pages are drawn with the PDF page underneath the ink (the PDF page spans its size in points times 226/72 in ink units, centred on x = 0 and starting at y = 0 at the top; only portrait pages are verified on a device); EPUB pages show strokes on white without the book text.
- `search_pages`: search handwriting and typed text in notebook pages. Required `query`. Optional `limit` (default 10, max 20). Returns one hit per page (its best-matching text): notebook id, page id, provenance (`native`, `ocr`, `vision_summary`), and a text snippet (max 300 chars). Does not return restricted content. Only available when `DATABASE_URL` is set.

## Page index

1. Apply the schema once, and again after upgrades: `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f lib/page-index/schema.sql`. `/api/index` never runs DDL and returns 503 `schema_missing` until this is done.
2. `POST /api/index` with `Authorization: Bearer <REMARKCP_AUTH_SECRET>` and an optional JSON body `{"limit": n}` (max pages to download, a positive integer; anything else returns 400). Each call walks the library, OCRs new or changed notebook pages, and image-only PDF pages (PDF background plus ink; PDF pages with a text layer are stored as native text without a model call or render (handwriting on them is not indexed); corrupt or password-protected PDFs and out-of-range pages are marked unsupported; PDFs never opened on the device get ids `<doc>/pdf-<n>`), with `google/gemini-2.5-flash` and embeds them with `openai/text-embedding-3-small` through Vercel AI Gateway, and returns `{processed, skipped, restricted, unsupported, failed, unembedded, documentsRemaining, done}`. Chunks of current, visible pages whose embedding failed (`unembedded`) are retried at the start of later calls.
3. Repeat the POST until `done` is `true`. Already indexed pages cost no download. A second concurrent call returns 409; the lease is renewed before every page and expires after 2 minutes if a call is killed (a pass that loses it stops and returns 409). A pass indexes at most 40 PDF pages and then returns `done: false`, even without a `limit`; repeat until `done`. A PDF that cannot be downloaded or opened is skipped for that pass (`failed` +1, one `index_pdf_failed` log line) and tried again on the next. If `failed` is above 0, repeat later: failed pages and PDFs are retried on the next call.

Pages whose typed text, OCR or summary looks like a credential are stored as restricted: no text, no PNG, never sent to a model again. Page images are sent to the OCR model before the OCR text is screened. Pages that fail every time (`.rm` versions other than 3, 5 and 6, too large to render or download, or failing 3 times with an error about the page itself: a model rejection (unusable output or a gateway 400/422) or an unexpected error such as pdf.js failing to read the page) are stored as unsupported. Never counted: auth, quota, rate-limit or 5xx model errors, reMarkable cloud or download errors, Blob or Postgres write errors, and render errors (canvas/resvg failing to load or run), because they say nothing about the page. Every failed page logs one `index_page_failed` line with `reason` (`error` counted; `cloud`, `download`, `model_error`, `storage`, `render` not; `model_rejected` counted once), error name, asset id and hash. Pages are stored as unsupported: no text, no PNG, not retried, and they do not block hiding. After upgrading, run `scripts/reset-unsupported.sql` once to retry pages marked unsupported by an older parser. To also retry pages that reached 3 failures but have no text (for example after an outage was counted by an earlier version), uncomment the opt-in block at the end of that script; a page the model really rejects costs at most 3 more model calls. Pages of notebooks that were deleted or moved to the trash are hidden from search only after a walk that read every document without errors. Hidden is not deleted: their text, chunks and PNGs stay in Postgres and Blob.

## Write tools

Off by default. With `REMARKCP_ENABLE_WRITES=true` (any other value keeps them off), the server also registers:

- `create_folder`: required `name`. Optional `parent` folder id; omit it for the root. Returns `{id}`.
- `upload_document`: required `title`, `content`, and `format` (`markdown`, `html`, `pdf`, or `epub`). Optional `parent` folder id. Markdown and HTML are plain text, rendered server side to a simple PDF with pdf-lib and standard fonts (no headless browser; characters outside Latin-1 become `?`). PDF and EPUB content is base64, max 20 MB decoded. Returns `{id}`.
- `move_document`: required `id` of a document or folder. Optional `parent` (a folder id, or `""` for the root) and `newName`; at least one is required. Returns `{id}`.

Safety rules:

- Writes only add new content-addressed blobs and swap the root with a generation check; on a conflict they reload and retry (up to 5 times). They follow the rmapi sync v3/v4 format and notify devices with `broadcast: true`.
- Nothing is ever deleted or overwritten. Uploads always create a new document id.
- Writes refuse to commit unless every line of the root index and of the touched document's index parses strictly (5 fields, 64-hex hash, integer counts, unique ids, a v4 header of `0:.:N:S` for the root or `0:<id>:N:S` for a document with a matching count), so an unexpected format is an error, never a dropped entry. A moved document keeps its index schema (v3 or v4).
- `move_document` changes only `parent` and/or `visibleName` in `.metadata`, and bumps `version`, sets `metadatamodified` and refreshes `lastModified` as rmapi does. Other files, including `.rm` pages, keep their hashes.
- `parent` must be an existing folder outside trash: `trash` and any folder inside trash are rejected, and a folder cannot move into itself or its descendants. An item already in trash can be renamed, or restored by moving it to a folder outside trash.
- Names are trimmed, non-empty, and at most 200 characters.
- Vercel limits serverless request bodies to about 4.5 MB, so large PDF or EPUB uploads may need a smaller file there even though the server accepts up to 20 MB.

## Stroke write (experimental)

With `REMARKCP_ENABLE_WRITES=true` and `REMARKCP_STROKE_WRITE_IDS` set, the server also registers:

- `backup_document`: required `id`. Saves the document's root line, index and every file to private Vercel Blob under `backups/<backupId>/`. Returns `{backupId, rootHash, generation, docSchemaHash, pages}`, where each page has `page`, `pageId`, `rmHash` and a stroke count.
- `write_page_strokes`: required `id`, `page` (1-based) and `text` (at most 60 characters: letters, digits, space, `. , ! ? ' " - : ; ( ) /`). Optional `layer` (`existing`, the default, appends line blocks under the parent of the page's last line block, like PR 210, and refuses a page with no ink; `new` adds a `reMarkCP` layer, not proven on a device), `expectedPageHash` (callers should pass the `rmHash` from `backup_document`) and `region` `{x, y, width, height}` in page units. It draws the text as black fineliner strokes, in empty space or inside `region`, never over existing ink. It is refused, before any backup, if the page would end with more than 5000 strokes. The page's existing bytes stay an exact prefix; only the page `.rm`, the document index and the root change. Every call reads the latest root and page, backs up the document, builds the page, and re-checks the root right before committing. On a root or page change or a generation conflict it starts over, at most 3 attempts in all, then stops with nothing committed; it also commits nothing once 150 s have passed. A root PUT whose acknowledgement is lost is checked against the root head and, if it landed, verified like any commit. If `expectedPageHash` is given and differs from the page it just read, it stops without retrying. After the commit it reads the page back (original bytes an exact prefix, original strokes identical, stroke count is old plus new, parses cleanly). If that fails it restores the document's line from the backup, unless someone else changed the document since (then `restored` is `false` and `reason` is `doc_changed`). It returns `backupId`, `attempts`, stroke counts, `prefixIdentical`, the old and new page and root hashes, `generation`, `nonWhiteBefore` and `nonWhiteAfter` (pixels that are not near white in the server's own render), `verified`, `restored`, `layer` and the text's `bbox`.
- `write_page_text`: required `id`, `page` (1-based) and `text` (1 to 1000 printable ASCII characters and newlines, at most 30 paragraphs). Optional `expectedPageHash` and `region` `{x, y, width, height}` in page units. It appends one native typed-text block (all paragraphs in the body style) to a page that has no typed text, and refuses a page that already has any text block, even an empty one. Without `region` the text goes in the tablet's own frame (x -468, width 936) at y 234, moving down in steps of 8 until it clears the ink; with `region` the box top is at `region.y`. Placement on devices is unproven: the tablet may draw the text at its own position, and a text block appended to a tablet-written page has not been tried on a device. Same safety flow as `write_page_strokes` (backup, re-check, 3 attempts, 150 s deadline, read-back, restore). Returns `backupId`, `attempts`, `chars`, `paragraphs`, `lines`, `pos`, `bbox`, the hashes, `nonWhiteBefore`, `nonWhiteAfter`, `verified`, `restored`, `restoreVerified` and `authorSource`.
- `add_image_page`: required `id` (a notebook listed in `REMARKCP_STROKE_WRITE_IDS`; only checked, the notebook is never read or changed), `png` (base64, at most 3 MB decoded and 4096 px on a side) and `expectedPageCount` (accepted so existing clients validate, ignored: nothing is appended). Optional `title` (default `Image YYYY-MM-DD HH:mm`, UTC) and `parent` (folder id outside trash, default the root). The image is saved as its own new one page PDF document through the `upload_document` path (always a new id, never an overwrite, same size and folder checks), not drawn into a notebook. The PDF page is the image's pixel size in points, scaled down so the long side is at most 842, with the image filling the page. Returns `id`, `title`, `parent`, `imageWidth`, `imageHeight` and `pdfBytes`.
- `restore_document`: required `backupId`. Replaces only that document's line in the current root with the backed-up one; it never puts back an old whole root. Any change to that notebook since the backup is discarded. If the read-back does not show the restore it returns `verified: false`.
- Only native notebooks listed in `REMARKCP_STROKE_WRITE_IDS` are touched. Each write, restore and backup logs JSON lines (ids, hashes, generation, attempt, outcome; never page text or the id list). Backups stay in Blob until you delete them.

## Append

With `REMARKCP_APPEND_IDS` set, the server registers `append_pdf_page`. It adds one page at the end of a PDF document and leaves every older page, its ink files and its page ids alone (the old PDF is rewritten with pdf-lib, keeping page order and sizes).

- Required `id` (a PDF document in `REMARKCP_APPEND_IDS`; a notebook or EPUB is refused untouched), exactly one of `pdf` (base64, exactly one page) or `png` (base64, at most 4096 px on a side, drawn like `add_image_page`), each at most 3 MB decoded, and `expectedPageCount`, the document's current page count: a different count stops with `invalid_input` "page count changed; the document has N pages now" and no retry (read it again and resend). The PDF after the append may not pass 20 MB.
- It appends the page to the `.pdf`, adds a `cPages` row (new page id, `redir` set to the new PDF page; for a tablet `content.pages` id list it appends the new id, and the new PDF page to `redirectionPageMap` if present) and raises `pageCount` in `.content`, and bumps `version` and `lastModified` in `.metadata`. Same safety flow as the stroke tools: backup first (`BLOB_STORE_ID`), re-check the root, at most 3 attempts and 150 s, read back, restore on a failed check. Returns `{id, pageCountBefore, pageCountAfter, pageId, pdfBytes, backupId, attempts, verified, reason, restored, restoreVerified}`; logs `remarkcp_stroke_write` lines (ids and hashes, never content).
- A document whose page list has no row (deleted or not) for some PDF page, or whose rows are all deleted (empty or partial `cPages` rows, a `content.pages` list or `redirectionPageMap` that does not match the PDF, or only ink files) is refused with `invalid_input` "unsupported page list" before any backup. The new row's `idx` is the highest existing one with its last letter stepped up (`ba`, `bb`, `bc`, ...), so keys do not grow on each append.
- Not proven on a device: firmware 3.x may keep `originalPageCount`, `cPages.original` and `sizeInBytes` in a PDF's `.content`. They are copied unchanged. The throwaway tablet test should record these three fields before and after an append, and whether the tablet shows the new page.
- Unproven on a device: that the tablet re-reads a changed `.pdf` in an existing document and which `.content` fields it needs. Try a throwaway PDF before a real one.
- Token for one rolling document, no writes, no folders:

  ```
  REMARKCP_APPEND_IDS=<rolling-pdf-id>
  REMARKCP_SCOPED_TOKENS=[{"label":"archie-append","token":"<append-token>","notebooks":["<rolling-pdf-id>"],"allowAppend":true}]
  ```

  Rollout: deploy this code first, then add `allowAppend` to the config. An older build rejects the unknown key and every scoped token gets 401.

- One token that reads two notebooks and appends to only one (`appendNotebooks`, here read only `<asf-id>` and read plus append `<briefs-id>`), in its own variable so no other token is rewritten:

  ```
  REMARKCP_APPEND_IDS=<briefs-id>
  REMARKCP_SCOPED_TOKEN_REMARKCP_ASF={"label":"remarkcp-asf","token":"<new-token>","notebooks":["<asf-id>","<briefs-id>"],"appendNotebooks":["<briefs-id>"]}
  ```

  Rollout: deploy this code first, then add the variable. An older build rejects the unknown key and every scoped token gets 401.

- Client setup for that token. The server name is fixed (`remarkcp`); `remarkcp-asf` is only this client's entry name. Field names vary by client:

  ```json
  {
    "mcpServers": {
      "remarkcp-asf": {
        "url": "https://<your-project>.vercel.app/mcp",
        "headers": { "Authorization": "Bearer <new-token>" }
      }
    }
  }
  ```

## Scoped tokens

Give a second agent its own token that sees only some notebooks. `REMARKCP_AUTH_SECRET` stays the master token with full access; with `REMARKCP_SCOPED_TOKENS` unset nothing changes.

1. Generate a token per agent: `openssl rand -hex 32`.
2. Find ids: call `list_documents` on the master connection (and open folders with its `folder` argument). Use the `id` values, not names.
3. Set `REMARKCP_SCOPED_TOKENS` on the Vercel project (Sensitive) to one line of JSON. This one is read only with one notebook and one folder; delete the key you do not need, but keep at least one id:

   ```json
   [{"label":"agent-b","token":"<paste the openssl output>","notebooks":["<notebook-id>"],"folders":["<folder-id>"]}]
   ```

   To let it write, add `"allowWrites":true`, and also set `REMARKCP_ENABLE_WRITES=true` and put each notebook id it may write in `REMARKCP_STROKE_WRITE_IDS`.
4. Redeploy.
5. Point the other agent at `https://<your-project>.vercel.app/mcp` with the header `Authorization: Bearer <that token>`. Its `status` call returns its `tokenLabel`, whether it is `readOnly`, and the `scope` ids it was given; if it gets 401, call `status` with the master token: `scopedTokensConfig: "invalid: ..."` names the entry and the field to fix (the same line is logged once per instance).

Rules:

- `label` is 1 to 40 letters, digits, `_` or `-`, unique, not `master`; `token` is at least 32 characters, unique, never the master secret. At least one id in `notebooks` or `folders`. Unknown keys are rejected.
- A folder covers every document and subfolder in it now and added later (resolved from the live library on each call). Trash is never in scope.
- Read tools show a filtered view: out of scope ids return `not_found` exactly like a missing id, paths start at the scope root (ancestor folder names never appear), `search_pages` ranks only in-scope documents, and `status` reports no deployment detail.
- `create_folder`, `upload_document` and `move_document` need the master token.
- `backup_document`, `write_page_strokes`, `write_page_text`, `add_image_page` and `restore_document` need `allowWrites: true`, the id in scope, and the id in `REMARKCP_STROKE_WRITE_IDS`. A denial says which: `forbidden` "read only" (set `allowWrites`), `forbidden` "not enabled for stroke writes" (add the id to the allowlist), `not_found` (not in scope, same as a missing id). `add_image_page` also needs a `parent` folder in scope (it creates a new PDF there).
- Invalid config (bad JSON, missing or duplicate label or token, token equal to the master, bad ids, unknown keys) fails closed for scoped tokens only: all of them get a plain 401, master keeps working, and master `status` shows `scopedTokensConfig` with the problem, never a token value.
- `append_pdf_page` needs `allowAppend: true` or `appendNotebooks`, the id in scope, the id in the token's append list and the id in `REMARKCP_APPEND_IDS`. It is independent of `allowWrites`. `allowAppend` is accepted only on an entry with exactly one notebook id and no folders and means `appendNotebooks` is that notebook. `appendNotebooks` is an optional array of at most 5 distinct ids, each also listed in `notebooks` (not through a folder); an entry may not have both `allowAppend` and `appendNotebooks`. Any other config fails closed like a bad entry. Without an append list the call is `forbidden`; an id outside scope or outside the list is `not_found`. `status` shows `canAppend` for such a token, true when a listed id is in `REMARKCP_APPEND_IDS`.
- Each token may live in its own variable `REMARKCP_SCOPED_TOKEN_<NAME>` (`NAME` is letters, digits and `_`), value one JSON object with the same keys as an array entry. The array is read first, then the variables sorted by name. A blank variable counts as unset (blank it and redeploy to revoke one token). A bad variable (bad JSON, not an object, invalid entry) disables only that token and shows in master `status` as `scopedTokensConfig` with the variable name and field, never a value; a bad array still ignores every scoped token. A repeated label, a repeated token or a token equal to the master secret rejects the later one (array first, then names in order), the earlier one keeps working, and `scopedTokensConfig` reports it.
- Deploy this code before setting `appendNotebooks` or any `REMARKCP_SCOPED_TOKEN_<NAME>` variable: an older build rejects the unknown key and every scoped token gets 401, and ignores the new variables.
- A tool without scope checks is denied to scoped tokens (`forbidden`), so a new tool stays closed until it is made scope aware. Single id tools read the id and its parent chain, not the whole library; a scoped call for an out of scope id can therefore return slightly faster or slower than one for a missing id.
- Each tool call logs one JSON line `{event: "mcp_tool", tokenLabel, tool, outcome, latencyMs}` (`outcome`: `ok`, `denied`, `not_found`, `error`); no token, id, name or content. `/api/index` stays master only.

## Skills

The [skills](skills/) folder has four short agent skills for MCP client agents: `remarkable-find`, `remarkable-print`, `remarkable-page-to-printable` and `remarkable-agent-write`.

## Example

```bash
curl -sS http://localhost:3000/mcp \
  -H "Authorization: Bearer $REMARKCP_AUTH_SECRET" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'
```
