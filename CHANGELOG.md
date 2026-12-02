# Changelog

## Unreleased

### Added

- Read-only reMarkable cloud sync client, `npm run register` for a device token, and `status` reporting `remarkableConnected`.
- Minimal Next.js App Router app with a Streamable HTTP MCP endpoint at `/mcp`.
- Bearer authentication for every `/mcp` request using `REMARKCP_AUTH_SECRET`.
- `status` tool that reports server name, version, `readOnly: true`, and whether `REMARKABLE_TOKEN` is configured.
