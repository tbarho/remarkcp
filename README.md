# reMarkCP

Hostable, authenticated MCP server for reMarkable tablets. Read only. Deploy it on Vercel and point an MCP client (Claude, Cursor, Grok) at `/mcp`.

## Setup

1. Copy `.env.example` to `.env.local`.
2. Set `REMARKCP_AUTH_SECRET` to a long random string. Clients send it as `Authorization: Bearer <secret>`.
3. Register a reMarkable device (below) and set `REMARKABLE_TOKEN` to the printed device token.

```bash
pnpm install
pnpm dev
```

The MCP endpoint is `http://localhost:3000/mcp`.

## Register (`npm run register`)

1. Open https://my.remarkable.com/device/browser/connect and copy the one-time code.
2. Run `npm run register -- <code>` (or `pnpm register <code>`).
3. Store the printed value as the `REMARKABLE_TOKEN` secret. The script prints the token once and never writes it to disk.

## Environment variables

| Name | Required | Description |
| --- | --- | --- |
| `REMARKCP_AUTH_SECRET` | Yes | Shared secret for bearer auth. If unset or empty, `/mcp` returns 503. |
| `REMARKABLE_TOKEN` | No | Device token from `npm run register`. `status` probes the cloud and returns `remarkableConnected` plus a short error class (`unconfigured`, `unauthorized`, or `unavailable`). Never a token or raw response. |

## Example

```bash
curl -sS http://localhost:3000/mcp \
  -H "Authorization: Bearer $REMARKCP_AUTH_SECRET" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'
```
