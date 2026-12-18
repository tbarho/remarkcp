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

// allowAppend is derived: true when appendNotebooks is not empty.
export type Scope = { notebooks: string[]; folders: string[]; allowWrites: boolean; allowAppend: boolean; appendNotebooks: string[] };

// Who a request is. Master has no scope and full access.
// configError is set on master when a scoped token config was rejected.
export type Access = { label: string; scope?: Scope; configError?: string };

const MASTER = "master";
const ARRAY_VAR = "REMARKCP_SCOPED_TOKENS";
const TOKEN_VAR = /^REMARKCP_SCOPED_TOKEN_[A-Za-z0-9_]+$/;
const id = z.string().min(1).max(80);
const entrySchema = z.strictObject({
  label: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  token: z.string().min(32),
  notebooks: z.array(id).default([]),
  folders: z.array(id).default([]),
  allowWrites: z.boolean().default(false),
  allowAppend: z.boolean().default(false),
  appendNotebooks: z.array(id).max(5).default([]),
});

type ScopedToken = Scope & { label: string; token: string };
type ConfigError = { name: string; text: string };

const HINTS: Record<string, string> = {
  label: "needs 1 to 40 letters, digits, _ or -",
  token: "needs at least 32 characters",
  notebooks: "needs an array of id strings",
  folders: "needs an array of id strings",
  allowWrites: "needs true or false",
  allowAppend: "needs true or false",
  appendNotebooks: "needs an array of up to 5 id strings",
};

// One entry's own shape and rules. Messages name the entry, its label when it is a plain label, and the field; never a value.
function parseEntry(item: unknown, where: (named: string) => string): string | ScopedToken {
  const parsed = entrySchema.safeParse(item);
  const label = (item as { label?: unknown } | null)?.label;
  const at = where(typeof label === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(label) ? ` (${label})` : "");
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue.code === "unrecognized_keys") {
      const key = issue.keys[0];
      return `${at} has an unknown key${/^[A-Za-z_]{1,30}$/.test(key) ? ` "${key}"` : ""}`;
    }
    const field = String(issue.path[0] ?? "");
    if (!field) return `${at} is not an object`;
    const missing = (item as Record<string, unknown>)[field] === undefined;
    return `${at} ${missing ? "missing" : "invalid"} ${field}: ${HINTS[field]}`;
  }
  const { allowAppend, appendNotebooks, ...entry } = parsed.data;
  if (entry.notebooks.length + entry.folders.length === 0) return `${at} needs a notebook or folder id`;
  if (allowAppend && (entry.notebooks.length !== 1 || entry.folders.length !== 0)) {
    return `${at} allowAppend needs exactly one notebook id and no folders`;
  }
  const raw = item as Record<string, unknown>;
  if ("allowAppend" in raw && "appendNotebooks" in raw) return `${at} cannot have both allowAppend and appendNotebooks`;
  if (appendNotebooks.some((n) => !entry.notebooks.includes(n))) return `${at} appendNotebooks must all be listed in notebooks`;
  if (new Set(appendNotebooks).size !== appendNotebooks.length) return `${at} appendNotebooks repeats an id`;
  const append = allowAppend ? [entry.notebooks[0]] : appendNotebooks;
  return { ...entry, allowAppend: append.length > 0, appendNotebooks: append };
}

// ref names the earlier token in a message: "entry 2" inside the array, a generic phrase across sources.
function clash(entry: ScopedToken, earlier: ScopedToken[], master: string, ref: (index: number) => string): string | null {
  if (entry.label === MASTER) return "uses the reserved label master";
  const sameLabel = earlier.findIndex((e) => e.label === entry.label);
  if (sameLabel !== -1) return `repeats the label of ${ref(sameLabel)}`;
  if (entry.token === master) return "token equals REMARKCP_AUTH_SECRET";
  const sameToken = earlier.findIndex((e) => e.token === entry.token);
  if (sameToken !== -1) return `token repeats ${ref(sameToken)}`;
  return null;
}

// The array is all or nothing.
function parseArray(raw: unknown, master: string): string | ScopedToken[] {
  if (!Array.isArray(raw)) return "not a JSON array";
  const entries: ScopedToken[] = [];
  for (const [index, item] of raw.entries()) {
    const parsed = parseEntry(item, (named) => `entry ${index + 1}${named}`);
    if (typeof parsed === "string") return parsed;
    const bad = clash(parsed, entries, master, (i) => `entry ${i + 1}`);
    if (bad) return `entry ${index + 1} (${parsed.label}) ${bad}`;
    entries.push(parsed);
  }
  return entries;
}

function scopedTokens(master: string): { tokens: ScopedToken[]; errors: ConfigError[] } {
  const raw = process.env[ARRAY_VAR];
  let tokens: ScopedToken[] = [];
  if (raw) {
    let parsed: string | ScopedToken[];
    try {
      parsed = parseArray(JSON.parse(raw), master);
    } catch {
      parsed = "not valid JSON";
    }
    if (typeof parsed === "string") return { tokens: [], errors: [{ name: ARRAY_VAR, text: parsed }] };
    tokens = parsed;
  }
  // One var per token: a bad one disables only itself.
  const errors: ConfigError[] = [];
  for (const name of Object.keys(process.env).filter((key) => TOKEN_VAR.test(key)).sort()) {
    const value = process.env[name]!;
    if (!value.trim()) continue;
    let json: unknown;
    try {
      json = JSON.parse(value);
    } catch {
      errors.push({ name, text: "not valid JSON" });
      continue;
    }
    const parsed = parseEntry(json, (named) => `entry${named}`);
    const bad = typeof parsed === "string" ? parsed : clash(parsed, tokens, master, () => "an earlier scoped token");
    if (typeof parsed === "string") errors.push({ name, text: parsed });
    else if (bad) errors.push({ name, text: `entry (${parsed.label}) ${bad}` });
    else tokens.push(parsed);
  }
  return { tokens, errors };
}

function bearer(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  const space = header.indexOf(" ");
  const scheme = space === -1 ? header : header.slice(0, space);
  return scheme.toLowerCase() === "bearer" && space !== -1 ? header.slice(space + 1) : "";
}

const logged = new Set<string>();

// /mcp entry: the master secret or a scoped token. A broken REMARKCP_SCOPED_TOKENS array
// ignores every scoped token (they get 401 like a wrong token); a broken per token var
// ignores only itself. Master keeps working and its status shows why. Each problem is
// logged once per instance (var name and field only), never to callers.
export function authenticate(request: Request): Response | Access {
  const secret = process.env.REMARKCP_AUTH_SECRET;
  if (!secret) return new Response("Service Unavailable", { status: 503 });

  const { tokens: scoped, errors } = scopedTokens(secret);
  const messages = errors.map((e) => (e.name === ARRAY_VAR ? `invalid: ${e.text}` : `${e.name} invalid: ${e.text}`));
  const error = messages.length ? messages.join("; ") : undefined;
  for (const [index, message] of messages.entries()) {
    if (logged.has(message)) continue;
    logged.add(message);
    console.error(errors[index].name === ARRAY_VAR ? `${ARRAY_VAR} ${message}` : message);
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
  logged.clear();
}
