import { createHash } from "node:crypto";
import { vi } from "vitest";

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
  files?: Record<string, string>;
};

// In-memory reMarkable cloud: content-addressed blobs plus a generation-checked root.
export function fakeCloud(seeds: Seed[], options: { rootSchema?: "3" | "4" } = {}) {
  const blobs = new Map<string, Buffer>();
  const requests: Request[] = [];
  const state = { hash: "", generation: 7, conflicts: 0 };

  const put = (bytes: Buffer | string) => {
    const buf = Buffer.from(bytes);
    const hash = sha256(buf);
    blobs.set(hash, buf);
    return { hash, size: buf.length };
  };

  const lines = seeds.map((seed) => {
    const files: Record<string, string> = {
      [`${seed.id}.metadata`]:
        typeof seed.meta === "string" ? seed.meta : JSON.stringify(seed.meta),
      ...seed.files,
    };
    const rows = Object.entries(files).map(([name, body]) => ({ name, ...put(body) }));
    const index = `3\n${rows.map((r) => `${r.hash}:0:${r.name}:0:${r.size}`).join("\n")}\n`;
    const doc = put(index);
    const size = rows.reduce((sum, r) => sum + r.size, 0);
    return `${doc.hash}:80000000:${seed.id}:${rows.length}:${size}`;
  });
  if (seeds.length > 0) {
    const schema = options.rootSchema ?? "3";
    const header = schema === "4" ? [`0:.:${lines.length}:0`] : [];
    state.hash = put([schema, ...header, ...lines].join("\n") + "\n").hash;
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const raw = init?.body;
    const body = raw == null ? Buffer.alloc(0) : Buffer.from(raw as Uint8Array | string);
    requests.push({ method, url, headers, body });

    if (url === USER_TOKEN_URL) return new Response("user-token");
    if (url === ROOT_GET_URL) {
      return Response.json({ hash: state.hash, generation: state.generation, schemaVersion: 4 });
    }
    if (url === ROOT_PUT_URL) {
      const next = JSON.parse(body.toString()) as { hash: string; generation: number };
      if (state.conflicts > 0) {
        state.conflicts--;
        state.generation++;
        return new Response("", { status: 412 });
      }
      if (next.generation !== state.generation) return new Response("", { status: 412 });
      state.hash = next.hash;
      state.generation++;
      return Response.json({ hash: state.hash, generation: state.generation });
    }
    if (url.startsWith(`${FILES_URL}/`)) {
      const hash = url.slice(FILES_URL.length + 1);
      if (method === "PUT") {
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
  const parse = (body: string) =>
    body
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => line.split(":"))
      .filter((parts) => parts.length >= 5)
      .map(([hash, type, id, files, size]) => ({
        hash,
        type,
        id,
        files: Number(files),
        size: Number(size),
      }));

  return {
    state,
    blobs,
    requests,
    fetchMock,
    text,
    rootText: () => text(state.hash),
    root: () => parse(text(state.hash)),
    docFiles: (id: string) => {
      const entry = parse(text(state.hash)).find((row) => row.id === id)!;
      return parse(text(entry.hash));
    },
    file: (id: string, name: string) => {
      const entry = parse(text(state.hash)).find((row) => row.id === id)!;
      const file = parse(text(entry.hash)).find((row) => row.id === name)!;
      return blobs.get(file.hash)!;
    },
    puts: () => requests.filter((r) => r.method === "PUT"),
  };
}
