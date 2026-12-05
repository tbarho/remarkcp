import { createHash, timingSafeEqual } from "node:crypto";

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

export function authorize(request: Request): Response | null {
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
