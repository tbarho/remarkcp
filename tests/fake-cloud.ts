import { createHash } from "node:crypto";
import { vi } from "vitest";
import { crc32c } from "@/lib/remarkable/write";

export const USER_TOKEN_URL =
  "https://webapp-prod.cloud.remarkable.engineering/token/json/2/user/new";
export const ROOT_GET_URL = "https://internal.cloud.remarkable.com/sync/v4/root";
export const ROOT_PUT_URL = "https://internal.cloud.remarkable.com/sync/v3/root";
export const FILES_URL = "https://internal.cloud.remarkable.com/sync/v3/files";

export const sha256 = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");

export type Request = {
  method: string;
  url: string;
  headers: Headers;
  body: Buffer;
};

export type Seed = {
  id: string;
  meta: Record<string, unknown> | string;
  files?: Record<string, string | Uint8Array>;
  // Schema of this item's docSchema. "4" is the rmapi-js shape: header
  // 0:<id>:N:S, root line type 0, hash = sha256 of the body.
  schema?: "3" | "4";
};

type Line = { hash: string; type: string; id: string; files: number; size: number };

const LINE = /^([0-9a-f]{64}):(\d+):([^:]+):(\d+):(\d+)$/;

// Strict like rmapi: exactly 5 fields, numeric counts, unique ids, v4 count matches.
// owner is the v4 header id: "." for the root, the item id for a docSchema.
export function parseIndex(body: string, owner = "."): Line[] {
  const [schema, ...rest] = body.replace(/\n$/, "").split("\n");
  if (schema !== "3" && schema !== "4") throw new Error(`bad schema ${schema}`);
  const header = schema === "4" ? /^0:([^:]+):(\d+):(\d+)$/.exec(rest.shift() ?? "") : null;
  if (schema === "4" && header?.[1] !== owner) throw new Error("bad v4 header");
  const lines = rest.map((line) => {
    const m = LINE.exec(line);
    if (!m) throw new Error(`bad line ${line}`);
    return { hash: m[1], type: m[2], id: m[3], files: Number(m[4]), size: Number(m[5]) };
  });
  if (new Set(lines.map((l) => l.id)).size !== lines.length) throw new Error("duplicate id");
  if (header && Number(header[2]) !== lines.length) throw new Error("count mismatch");
  if (header && Number(header[3]) !== lines.reduce((s, l) => s + l.size, 0)) {
    throw new Error("size mismatch");
  }
  return lines;
}

const sorted = (lines: Line[]) => lines.every((l, i) => i === 0 || lines[i - 1].id < l.id);

// In-memory reMarkable cloud: content-addressed blobs plus a generation-checked root.
// Rejects with 400 what the real cloud rejects: bad hashes, bad crc32c, unsorted
// or inconsistent indexes.
export function fakeCloud(seeds: Seed[], options: { rootSchema?: "3" | "4" } = {}) {
  const blobs = new Map<string, Buffer>();
  const requests: Request[] = [];
  const state = {
    hash: "",
    generation: 7,
    conflicts: 0,
    rejected: [] as string[],
    // Runs first for every request with a per method+url call count; a Response replaces the cloud's.
    intercept: undefined as ((req: Request, n: number) => Response | undefined) | undefined,
  };
  const calls = new Map<string, number>();

  const put = (bytes: Uint8Array | string) => {
    const buf = Buffer.from(bytes);
    const hash = sha256(buf);
    blobs.set(hash, buf);
    return { hash, size: buf.length };
  };

  const entries = seeds.map((seed) => {
    const files: Record<string, string | Uint8Array> = {
      [`${seed.id}.metadata`]:
        typeof seed.meta === "string" ? seed.meta : JSON.stringify(seed.meta),
      ...seed.files,
    };
    const rows = Object.entries(files)
      .map(([name, body]) => ({ name, ...put(body) }))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    const size = rows.reduce((sum, r) => sum + r.size, 0);
    const v4 = seed.schema === "4";
    const header = v4 ? [`4\n0:${seed.id}:${rows.length}:${size}`] : ["3"];
    const index = `${[...header, ...rows.map((r) => `${r.hash}:0:${r.name}:0:${r.size}`)].join("\n")}\n`;
    const hash = v4
      ? sha256(index)
      : sha256(Buffer.concat(rows.map((r) => Buffer.from(r.hash, "hex"))));
    blobs.set(hash, Buffer.from(index));
    return { line: `${hash}:${v4 ? 0 : 80000000}:${seed.id}:${rows.length}:${size}`, size };
  });
  if (seeds.length > 0) {
    const schema = options.rootSchema ?? "3";
    const total = entries.reduce((sum, e) => sum + e.size, 0);
    const header = schema === "4" ? [`0:.:${entries.length}:${total}`] : [];
    const lines = entries.map((e) => e.line).sort((a, b) => (a.split(":")[2] < b.split(":")[2] ? -1 : 1));
    state.hash = put([schema, ...header, ...lines].join("\n") + "\n").hash;
  }

  const guard = (check: () => string | null): string | null => {
    try {
      return check();
    } catch (err) {
      return (err as Error).message;
    }
  };

  const reject = (reason: string) => {
    state.rejected.push(reason);
    return new Response(reason, { status: 400 });
  };

  // Returns a reason the cloud would refuse this docSchema, or null.
  const badDocSchema = (hash: string, name: string, body: Buffer): string | null => {
    const text = body.toString();
    const lines = parseIndex(text, name.replace(/\.docSchema$/, ""));
    if (!sorted(lines)) return "unsorted docSchema";
    for (const line of lines) {
      const blob = blobs.get(line.hash);
      if (!blob || blob.length !== line.size) return `missing file ${line.id}`;
    }
    const expected = text.startsWith("4\n")
      ? sha256(body)
      : sha256(Buffer.concat(lines.map((l) => Buffer.from(l.hash, "hex"))));
    return expected === hash ? null : "docSchema hash mismatch";
  };

  const badRoot = (hash: string): string | null => {
    const blob = blobs.get(hash);
    if (!blob) return "missing root index";
    const lines = parseIndex(blob.toString());
    if (!sorted(lines)) return "invalid root schema";
    for (const line of lines) {
      const doc = blobs.get(line.hash);
      if (!doc) return `missing docSchema ${line.id}`;
      const files = parseIndex(doc.toString(), line.id);
      const size = files.reduce((s, f) => s + f.size, 0);
      if (files.length !== line.files || size !== line.size) return `bad entry ${line.id}`;
    }
    return null;
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const raw = init?.body;
    const body = raw == null ? Buffer.alloc(0) : Buffer.from(raw as Uint8Array | string);
    const req = { method, url, headers, body };
    requests.push(req);
    const n = (calls.get(`${method} ${url}`) ?? 0) + 1;
    calls.set(`${method} ${url}`, n);
    const faked = state.intercept?.(req, n);
    if (faked) return faked;

    if (url === USER_TOKEN_URL) return new Response("user-token");
    if (url === ROOT_GET_URL) {
      return Response.json({ hash: state.hash, generation: state.generation, schemaVersion: 4 });
    }
    if (method === "PUT" && headers.get("x-goog-hash") !== `crc32c=${crc32c(body)}`) {
      return reject("bad crc32c");
    }
    if (url === ROOT_PUT_URL) {
      const next = JSON.parse(body.toString()) as { hash: string; generation: number };
      if (state.conflicts > 0) {
        state.conflicts--;
        state.generation++;
        return new Response("", { status: 412 });
      }
      if (next.generation !== state.generation) return new Response("", { status: 412 });
      const bad = guard(() => badRoot(next.hash));
      if (bad) return reject(bad);
      state.hash = next.hash;
      state.generation++;
      return Response.json({ hash: state.hash, generation: state.generation });
    }
    if (url.startsWith(`${FILES_URL}/`)) {
      const hash = url.slice(FILES_URL.length + 1);
      if (method === "PUT") {
        const name = headers.get("rm-filename") ?? "";
        const bad =
          name.endsWith(".docSchema") && name !== "root.docSchema"
            ? guard(() => badDocSchema(hash, name, body))
            : sha256(body) === hash
              ? null
              : "blob hash mismatch";
        if (bad) return reject(bad);
        blobs.set(hash, body);
        return new Response("", { status: 200 });
      }
      const blob = blobs.get(hash);
      return blob ? new Response(new Uint8Array(blob)) : new Response("", { status: 404 });
    }
    throw new Error(`unexpected ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);

  const text = (hash: string) => blobs.get(hash)!.toString();

  // The tablet syncing: replaces one file (null removes it) of a document and swaps the root, bumping the generation.
  const tabletWrite = (id: string, name: string, bytes: Uint8Array | string | null) => {
    const rootText = text(state.hash);
    const rootV4 = rootText.startsWith("4\n");
    const rootLines = parseIndex(rootText);
    const entry = rootLines.find((row) => row.id === id)!;
    const docText = text(entry.hash);
    const v4 = docText.startsWith("4\n");
    const file = bytes === null ? null : put(bytes);
    const rows = parseIndex(docText, id).flatMap((f) => (f.id !== name ? [f] : file ? [{ ...f, ...file }] : []));
    const size = rows.reduce((sum, f) => sum + f.size, 0);
    const header = v4 ? ["4", `0:${id}:${rows.length}:${size}`] : ["3"];
    const index = `${[...header, ...rows.map((f) => `${f.hash}:0:${f.id}:0:${f.size}`)].join("\n")}\n`;
    const hash = v4 ? sha256(index) : sha256(Buffer.concat(rows.map((f) => Buffer.from(f.hash, "hex"))));
    blobs.set(hash, Buffer.from(index));
    const lines = rootLines.map((row) => (row.id === id ? { ...row, hash, size } : row));
    const total = lines.reduce((sum, l) => sum + l.size, 0);
    const rootHeader = rootV4 ? ["4", `0:.:${lines.length}:${total}`] : ["3"];
    const body = `${[...rootHeader, ...lines.map((l) => `${l.hash}:${l.type}:${l.id}:${l.files}:${l.size}`)].join("\n")}\n`;
    state.hash = put(body).hash;
    state.generation++;
  };

  return {
    state,
    tabletWrite,
    blobs,
    requests,
    fetchMock,
    text,
    rootText: () => text(state.hash),
    root: () => parseIndex(text(state.hash)),
    docFiles: (id: string) => {
      const entry = parseIndex(text(state.hash)).find((row) => row.id === id)!;
      return parseIndex(text(entry.hash), id);
    },
    file: (id: string, name: string) => {
      const entry = parseIndex(text(state.hash)).find((row) => row.id === id)!;
      const file = parseIndex(text(entry.hash), id).find((row) => row.id === name)!;
      return blobs.get(file.hash)!;
    },
    puts: () => requests.filter((r) => r.method === "PUT"),
  };
}
