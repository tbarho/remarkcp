# reMarkCP

Hostable, authenticated MCP server for reMarkable tablets. Read only. Deploy it on Vercel and point an MCP client (Claude, Cursor, Grok) at `/mcp`.

## Setup

1. Copy `.env.example` to `.env.local`.
2. Set `REMARKCP_AUTH_SECRET` to a long random string. Clients send it as `Authorization: Bearer <secret>`.
3. Optionally set `REMARKABLE_TOKEN`. The `status` tool reports only whether it is set.

```bash
pnpm install
pnpm dev
```

The MCP endpoint is `http://localhost:3000/mcp`.

## Environment variables

| Name | Required | Description |
| --- | --- | --- |
| `REMARKCP_AUTH_SECRET` | Yes | Shared secret for bearer auth. If unset or empty, `/mcp` returns 503. |
| `REMARKABLE_TOKEN` | No | reMarkable cloud token. Not called yet. `status` returns a boolean only. |

## Example

```bash
curl -sS http://localhost:3000/mcp \
  -H "Authorization: Bearer $REMARKCP_AUTH_SECRET" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'
```
