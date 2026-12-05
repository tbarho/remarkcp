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
| `REMARKCP_ENABLE_WRITES` | No | Set to exactly `true` to register the write tools. Off by default. See [Write tools](#write-tools). |

## Tools

Tools are read only unless `REMARKCP_ENABLE_WRITES=true`. Cloud errors return a short class (`unconfigured`, `unauthorized`, `unavailable`, `not_found`, `ambiguous`, or `invalid_input`), never a token or raw response. `ambiguous` lists colliding folder ids in the message.

- `status`: server name, version, `readOnly`, `writesEnabled`, whether `REMARKABLE_TOKEN` is set, and whether the cloud accepted a token exchange.
- `list_documents`: direct children of a folder. Optional `folder` (a path like `/Work/Meetings` or a folder id; default is the root) and `includeTrash` (default false). Each item has id, name, type (`folder` or `document`), file type (`notebook`, `pdf`, or `epub`), path, and last modified. Folders first, then name.
- `search_documents`: required `query`, matched as a case-insensitive substring of the name. Optional `type` (`folder` or `document`) and `limit` (default 25, max 100). Does not search document content.
- `read_document`: required `id`. Optional `pages` (a range like `1-3`, max 20 pages per call). A cut range sets `truncated` and `nextPage`. Returns page count plus per-page text and highlights. Notebooks use typed text from `.rm` pages. PDFs add extracted text. EPUB text extraction is unsupported; highlights still return.
- `render_page`: required `id` and `page` (1-based). Returns a PNG of the page (max 1200 px tall) as inline image content. Notebooks draw ink strokes. PDF and EPUB pages show annotation strokes on white; the PDF background is not included.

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

## Example

```bash
curl -sS http://localhost:3000/mcp \
  -H "Authorization: Bearer $REMARKCP_AUTH_SECRET" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'
```
