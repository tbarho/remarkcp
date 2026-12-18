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

export type Scope = { notebooks: string[]; folders: string[]; allowWrites: boolean; allowAppend: boolean };

// Who a request is. Master has no scope and full access.
// configError is set on master when REMARKCP_SCOPED_TOKENS was rejected.
export type Access = { label: string; scope?: Scope; configError?: string };

const MASTER = "master";
const id = z.string().min(1).max(80);
const entrySchema = z.strictObject({
  label: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  token: z.string().min(32),
  notebooks: z.array(id).default([]),
  folders: z.array(id).default([]),
  allowWrites: z.boolean().default(false),
  allowAppend: z.boolean().default(false),
});

type ScopedToken = Scope & { label: string; token: string };

const HINTS: Record<string, string> = {
  label: "needs 1 to 40 letters, digits, _ or -",
  token: "needs at least 32 characters",
  notebooks: "needs an array of id strings",
  folders: "needs an array of id strings",
  allowWrites: "needs true or false",
  allowAppend: "needs true or false",
};

// Messages name the entry number, its label when it is a plain label, and the field; never a value.
function configError(raw: unknown, master: string): string | ScopedToken[] {
  if (!Array.isArray(raw)) return "not a JSON array";
  const entries: ScopedToken[] = [];
  for (const [index, item] of raw.entries()) {
    const parsed = entrySchema.safeParse(item);
    const label = (item as { label?: unknown } | null)?.label;
    const named = typeof label === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(label) ? ` (${label})` : "";
    const where = `entry ${index + 1}${named}`;
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      if (issue.code === "unrecognized_keys") {
        const key = issue.keys[0];
        return `${where} has an unknown key${/^[A-Za-z_]{1,30}$/.test(key) ? ` "${key}"` : ""}`;
      }
      const field = String(issue.path[0] ?? "");
      if (!field) return `${where} is not an object`;
      const missing = (item as Record<string, unknown>)[field] === undefined;
      return `${where} ${missing ? "missing" : "invalid"} ${field}: ${HINTS[field]}`;
    }
    const entry = parsed.data;
    if (entry.notebooks.length + entry.folders.length === 0) {
      return `${where} needs a notebook or folder id`;
    }
    if (entry.allowAppend && (entry.notebooks.length !== 1 || entry.folders.length !== 0)) {
      return `${where} allowAppend needs exactly one notebook id and no folders`;
    }
    if (entry.label === MASTER) return `${where} uses the reserved label master`;
    const sameLabel = entries.findIndex((e) => e.label === entry.label);
    if (sameLabel !== -1) return `${where} repeats the label of entry ${sameLabel + 1}`;
    if (entry.token === master) return `${where} token equals REMARKCP_AUTH_SECRET`;
    const sameToken = entries.findIndex((e) => e.token === entry.token);
    if (sameToken !== -1) return `${where} token repeats entry ${sameToken + 1}`;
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

let logged = false;

// /mcp entry: the master secret or a scoped token. A broken scoped config ignores
// every scoped token (they get 401 like a wrong token); master keeps working and
// its status shows why. The detail is logged once per instance, never to callers.
export function authenticate(request: Request): Response | Access {
  const secret = process.env.REMARKCP_AUTH_SECRET;
  if (!secret) return new Response("Service Unavailable", { status: 503 });

  const config = scopedTokens(secret);
  const scoped = typeof config === "string" ? [] : config;
  const error = typeof config === "string" ? `invalid: ${config}` : undefined;
  if (error && !logged) {
    logged = true;
    console.error(`REMARKCP_SCOPED_TOKENS ${error}`);
  }

  const token = bearer(request);
  // Compare against every token, no early exit.
  let found: Access | null = null;
  if (tokensEqual(token, secret)) found = error ? { label: MASTER, configError: error } : { label: MASTER };
  for (const { label, token: candidate, ...scope } of scoped) {
    if (tokensEqual(token, candidate)) found = { label, scope };
  }
  return found ?? unauthorized();
}

export function resetAuthLog(): void {
  logged = false;
}
