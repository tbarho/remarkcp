# Changelog

## Unreleased

### Added

- `list_documents` and `search_documents` tools for folder listing and name search.
- Read-only reMarkable cloud sync client, `pnpm register` for a device token, and `status` reporting `remarkableConnected`.
- Minimal Next.js App Router app with a Streamable HTTP MCP endpoint at `/mcp`.
- Bearer authentication for every `/mcp` request using `REMARKCP_AUTH_SECRET`.
- `status` tool that reports server name, version, `readOnly: true`, and whether `REMARKABLE_TOKEN` is configured.
