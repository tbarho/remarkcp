import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";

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

export type Scope = { notebooks: string[]; folders: string[]; allowWrites: boolean };

// Who a request is. Master has no scope and full access.
export type Access = { label: string; scope?: Scope };

const MASTER = "master";
const id = z.string().min(1).max(80);
const entrySchema = z.strictObject({
  label: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  token: z.string().min(32),
  notebooks: z.array(id).default([]),
  folders: z.array(id).default([]),
  allowWrites: z.boolean().default(false),
});

type ScopedToken = Scope & { label: string; token: string };

// Messages name the entry number and field only, never a value.
function configError(raw: unknown, master: string): string | ScopedToken[] {
  if (!Array.isArray(raw)) return "not a JSON array";
  const entries: ScopedToken[] = [];
  for (const [index, item] of raw.entries()) {
    const n = index + 1;
    const parsed = entrySchema.safeParse(item);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = String(issue.path[0] ?? "");
      if (issue.code === "unrecognized_keys") return `entry ${n} has an unknown key`;
      if (!field) return `entry ${n} is not an object`;
      const missing = (item as Record<string, unknown>)[field] === undefined;
      return `entry ${n} ${missing ? "missing" : "invalid"} ${field}`;
    }
    const entry = parsed.data;
    if (entry.notebooks.length + entry.folders.length === 0) {
      return `entry ${n} needs a notebook or folder id`;
    }
    if (entry.label === MASTER || entries.some((e) => e.label === entry.label)) {
      return `entry ${n} has a duplicate label`;
    }
    if (entry.token === master || entries.some((e) => e.token === entry.token)) {
      return `entry ${n} has a duplicate token`;
    }
    entries.push(entry);
  }
  return entries;
}

function scopedTokens(master: string): string | ScopedToken[] {
  const raw = process.env.REMARKCP_SCOPED_TOKENS;
  if (!raw) return [];
  try {
    return configError(JSON.parse(raw), master);
  } catch {
    return "not valid JSON";
  }
}

function bearer(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  const space = header.indexOf(" ");
  const scheme = space === -1 ? header : header.slice(0, space);
  return scheme.toLowerCase() === "bearer" && space !== -1 ? header.slice(space + 1) : "";
}

// /mcp entry: the master secret or a scoped token. A broken scoped config fails
// closed for every token, master included.
export function authenticate(request: Request): Response | Access {
  const secret = process.env.REMARKCP_AUTH_SECRET;
  if (!secret) return new Response("Service Unavailable", { status: 503 });

  const scoped = scopedTokens(secret);
  if (typeof scoped === "string") {
    const message = `REMARKCP_SCOPED_TOKENS invalid: ${scoped}`;
    console.error(message);
    return new Response(message, { status: 503 });
  }

  const token = bearer(request);
  // Compare against every token, no early exit.
  let found: Access | null = null;
  if (tokensEqual(token, secret)) found = { label: MASTER };
  for (const { label, token: candidate, ...scope } of scoped) {
    if (tokensEqual(token, candidate)) found = { label, scope };
  }
  return found ?? unauthorized();
}
