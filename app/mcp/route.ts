import { createHash, timingSafeEqual } from "node:crypto";
import { createMcpHandler } from "mcp-handler";
import { version } from "../../package.json";
import { checkConnection } from "../../lib/remarkable";

const mcp = createMcpHandler(
  (server) => {
    server.registerTool(
      "status",
      {
        description:
          "Server name, version, read-only flag, whether a reMarkable token is configured, and whether the cloud accepted a token exchange. Connection errors are a short class only.",
      },
      async () => {
        const remarkable = await checkConnection();
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                name: "remarkcp",
                version,
                readOnly: true,
                remarkableTokenConfigured: Boolean(process.env.REMARKABLE_TOKEN),
                remarkableConnected: remarkable.connected,
                remarkableError: remarkable.error,
              }),
            },
          ],
        };
      },
    );
  },
  { serverInfo: { name: "remarkcp", version } },
);

function unauthorized(): Response {
  return new Response("Unauthorized", {
    status: 401,
    headers: { "WWW-Authenticate": "Bearer" },
  });
}

function tokensEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

function authorize(request: Request): Response | null {
  const secret = process.env.REMARKCP_AUTH_SECRET;
  if (!secret) {
    return new Response("Service Unavailable", { status: 503 });
  }

  const header = request.headers.get("authorization");
  if (!header) return unauthorized();

  const space = header.indexOf(" ");
  const scheme = space === -1 ? header : header.slice(0, space);
  const token = space === -1 ? "" : header.slice(space + 1);
  if (scheme.toLowerCase() !== "bearer" || !token || !tokensEqual(token, secret)) {
    return unauthorized();
  }

  return null;
}

async function handle(request: Request): Promise<Response> {
  return authorize(request) ?? mcp(request);
}

export { handle as DELETE, handle as GET, handle as POST };
