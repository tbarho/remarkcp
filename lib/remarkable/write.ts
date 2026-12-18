import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  RemarkableError,
  exchangeUserToken,
  resetRemarkableClient,
  type FileEntry,
} from ".";
import { renderPdf } from "./pdf";

// Sync v3/v4 write path, same wire format as rmapi (ddvk/rmapi api/sync15).
const STORAGE_ORIGIN = "https://internal.cloud.remarkable.com";
const ROOT_GET_URL = `${STORAGE_ORIGIN}/sync/v4/root`;
const ROOT_PUT_URL = `${STORAGE_ORIGIN}/sync/v3/root`;
const FILES_URL = `${STORAGE_ORIGIN}/sync/v3/files`;
const BLOB_HASH = /^[0-9a-f]{64}$/;
const INDEX_LINE = /^([0-9a-f]{64}):(\d+):([^:]+):(\d+):(\d+)$/;
const V4_HEADER = /^0:([^:]+):(\d+):(\d+)$/;
const MAX_ATTEMPTS = 5;
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

export type UploadFormat = "markdown" | "html" | "pdf" | "epub";

export type RootEntry = { hash: string; id: string; files: number; size: number };

export type Schema = "3" | "4";

type Item = {
  schema: Schema;
  files: FileEntry[];
  meta: Record<string, unknown>;
  type: string | undefined;
  parent: string;
  version: number;
};

const metadataShape = z.looseObject({
  type: z.string().optional(),
  parent: z.string().optional(),
  deleted: z.boolean().optional(),
  version: z.number().optional(),
});

function invalid(message: string): RemarkableError {
  return new RemarkableError("invalid_input", 0, message);
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const CRC32C_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
  return c >>> 0;
});

export function crc32c(bytes: Uint8Array): string {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC32C_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  const out = Buffer.alloc(4);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return out.toString("base64");
}

async function call(
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: BodyInit,
): Promise<Response> {
  const go = async (token: string) => {
    try {
      return await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...headers },
        body,
      });
    } catch {
      throw new RemarkableError("unavailable");
    }
  };
  let res = await go(await exchangeUserToken());
  if (res.status === 401) {
    resetRemarkableClient();
    res = await go(await exchangeUserToken());
  }
  return res;
}

function check(res: Response): Response {
  if (!res.ok) {
    throw new RemarkableError(
      res.status === 401 ? "unauthorized" : "unavailable",
      res.status,
    );
  }
  return res;
}

// Raw bytes of a cloud blob, untrimmed.
export async function getBytes(hash: string, name: string): Promise<Buffer> {
  if (!BLOB_HASH.test(hash)) throw new RemarkableError("unavailable");
  return Buffer.from(await check(await call("GET", `${FILES_URL}/${hash}`, { "rm-filename": name })).arrayBuffer());
}

async function getBlob(hash: string, name: string): Promise<string> {
  return (await getBytes(hash, name)).toString().trim();
}

export async function putBlob(name: string, bytes: Buffer, hash = sha256(bytes)): Promise<FileEntry> {
  check(
    await call(
      "PUT",
      `${FILES_URL}/${hash}`,
      {
        "rm-filename": name,
        "content-type":
          name === "root.docSchema" ? "text/plain; charset=UTF-8" : "application/octet-stream",
        "x-goog-hash": `crc32c=${crc32c(bytes)}`,
      },
      new Uint8Array(bytes),
    ),
  );
  return { hash, id: name, size: bytes.length };
}

const rootResponse = z.object({ hash: z.string(), generation: z.number() });

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function byId<T extends { id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : 1;
}

// Strict v3/v4 index parse. The write path rewrites what it reads, so any line
// it does not fully understand must stop the write instead of being dropped.
// A v4 header names "." for the root and the document id for a docSchema.
export function parseIndex(text: string, name: string, owner: string): { schema: Schema; entries: RootEntry[] } {
  const malformed = () => new RemarkableError("unavailable", 0, `malformed index ${name}`);
  const [schema, ...lines] = text.split("\n");
  if (schema !== "3" && schema !== "4") throw malformed();
  let expected: number | undefined;
  if (schema === "4") {
    const header = V4_HEADER.exec(lines.shift() ?? "");
    if (!header || header[1] !== owner) throw malformed();
    expected = Number(header[2]);
  }
  const entries = lines.map((line) => {
    const parts = INDEX_LINE.exec(line);
    if (!parts) throw malformed();
    return { hash: parts[1], id: parts[3], files: Number(parts[4]), size: Number(parts[5]) };
  });
  if (new Set(entries.map((e) => e.id)).size !== entries.length) throw malformed();
  if (expected !== undefined && expected !== entries.length) throw malformed();
  return { schema, entries };
}

// The root pointer only: hash and generation, without the index.
export async function rootHead(): Promise<{ hash: string; generation: number }> {
  const text = await check(await call("GET", ROOT_GET_URL, {})).text();
  const root = rootResponse.safeParse(json(text));
  if (!root.success) throw new RemarkableError("unavailable");
  return root.data;
}

export async function loadRoot(): Promise<{ hash: string; generation: number; entries: RootEntry[] }> {
  const { hash, generation } = await rootHead();
  if (!hash) return { hash, generation, entries: [] };
  return { hash, generation, entries: parseIndex(await getBlob(hash, "root.docSchema"), "root.docSchema", ".").entries };
}

export async function documentFiles(entry: RootEntry): Promise<{ schema: Schema; files: FileEntry[] }> {
  const name = `${entry.id}.docSchema`;
  const { schema, entries } = parseIndex(await getBlob(entry.hash, name), name, entry.id);
  return { schema, files: entries.map(({ hash, id, size }) => ({ hash, id, size })) };
}

export function rootIndex(entries: RootEntry[]): Buffer {
  const sorted = [...entries].sort(byId);
  const total = sorted.reduce((sum, entry) => sum + entry.size, 0);
  const lines = [
    "4",
    `0:.:${sorted.length}:${total}`,
    ...sorted.map((e) => `${e.hash}:0:${e.id}:${e.files}:${e.size}`),
  ];
  return Buffer.from(`${lines.join("\n")}\n`);
}

// Uploads a docSchema in the given schema, like rmapi-js putEntries. A v3 hash
// is sha256 of the sorted binary file hashes; a v4 hash is sha256 of the body.
export async function putDocument(id: string, files: FileEntry[], schema: Schema = "3"): Promise<RootEntry> {
  const sorted = [...files].sort(byId);
  const size = sorted.reduce((sum, f) => sum + f.size, 0);
  const header = schema === "4" ? [`0:${id}:${sorted.length}:${size}`] : [];
  const lines = [schema, ...header, ...sorted.map((f) => `${f.hash}:0:${f.id}:0:${f.size}`)];
  const body = Buffer.from(`${lines.join("\n")}\n`);
  const hash =
    schema === "4" ? sha256(body) : sha256(Buffer.concat(sorted.map((f) => Buffer.from(f.hash, "hex"))));
  await putBlob(`${id}.docSchema`, body, hash);
  return { hash, id, files: sorted.length, size };
}

// Swaps the root. Returns the new generation, or null on a 412 generation conflict.
// Like rmapi, a 200 that echoes another root hash did not commit ours.
export async function putRoot(hash: string, generation: number): Promise<number | null> {
  const body = Buffer.from(JSON.stringify({ broadcast: true, hash, generation }));
  const res = await call(
    "PUT",
    ROOT_PUT_URL,
    {
      "rm-filename": "roothash",
      "content-type": "application/octet-stream",
      "x-goog-hash": `crc32c=${crc32c(body)}`,
    },
    new Uint8Array(body),
  );
  if (res.status === 412) return null;
  const root = rootResponse.safeParse(json(await check(res).text()));
  if (!root.success || root.data.hash !== hash) {
    throw new RemarkableError("unavailable", res.status, "root hash mismatch; the write may have been applied, list before retrying");
  }
  return root.data.generation;
}

// Reads the root, applies mutate, then swaps the root with a generation check.
async function commit(mutate: (entries: RootEntry[]) => Promise<RootEntry[]>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const { generation, entries } = await loadRoot();
    const { hash } = await putBlob("root.docSchema", rootIndex(await mutate(entries)));
    if ((await putRoot(hash, generation)) !== null) return;
    if (attempt === MAX_ATTEMPTS) {
      throw new RemarkableError("unavailable", 412, "generation conflict");
    }
    await sleep(attempt * 50 + Math.random() * 50);
  }
}

async function readItem(entries: RootEntry[], id: string): Promise<Item> {
  const entry = entries.find((row) => row.id === id);
  if (!entry) throw new RemarkableError("not_found");
  const { schema, files } = await documentFiles(entry);
  const metaFile = files.find((file) => file.id.endsWith(".metadata"));
  if (!metaFile) throw new RemarkableError("not_found");
  const text = await getBlob(metaFile.hash, metaFile.id);
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new RemarkableError("unavailable");
  }
  const parsed = metadataShape.safeParse(meta);
  if (!parsed.success) throw new RemarkableError("unavailable");
  if (parsed.data.deleted) throw new RemarkableError("not_found");
  return {
    schema,
    files,
    meta,
    type: parsed.data.type,
    parent: parsed.data.parent ?? "",
    version: parsed.data.version ?? 0,
  };
}

// Checks parent is a live folder outside trash. Walks every ancestor, so a
// folder under trash is refused and moving id under itself is caught.
async function requireFolder(entries: RootEntry[], parent: string, moving?: string): Promise<void> {
  if (!parent) return;
  if (parent === "trash") throw invalid("parent cannot be trash");
  let cursorId = parent;
  for (let depth = 0; cursorId; depth++) {
    if (cursorId === moving) throw invalid("cannot move a folder into itself");
    if (cursorId === "trash") throw invalid("parent is in trash");
    if (depth > entries.length) throw invalid("parent folder chain loops");
    let item: Item;
    try {
      item = await readItem(entries, cursorId);
    } catch (err) {
      if (err instanceof RemarkableError && err.code === "not_found") {
        throw invalid(depth === 0 ? "parent not found" : `ancestor ${cursorId} not found`);
      }
      throw err;
    }
    if (item.type !== "CollectionType") {
      throw invalid(depth === 0 ? "parent is not a folder" : `ancestor ${cursorId} is not a folder`);
    }
    cursorId = item.parent;
  }
}

function newMetadata(name: string, parent: string, type: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      visibleName: name,
      type,
      parent,
      lastModified: String(Date.now()),
      lastOpened: "",
      lastOpenedPage: 0,
      version: 0,
      pinned: false,
      synced: true,
      modified: false,
      deleted: false,
      metadatamodified: false,
    }),
  );
}

function documentContent(fileType: "pdf" | "epub"): Buffer {
  const last = [
    "LastBallpointColor", "LastBallpointSize", "LastCalligraphyColor", "LastCalligraphySize",
    "LastEraserSize", "LastFinelinerColor", "LastFinelinerSize", "LastHighlighterColor",
    "LastHighlighterSize", "LastMarkerColor", "LastMarkerSize", "LastPencilColor",
    "LastPencilSize", "LastTool",
  ];
  return Buffer.from(
    JSON.stringify({
      dummyDocument: false,
      extraMetadata: Object.fromEntries(last.map((key) => [key, key === "LastTool" ? "Finelinerv2" : ""])),
      fileType,
      fontName: "",
      lastOpenedPage: 0,
      lineHeight: -1,
      margins: 180,
      orientation: "",
      pageCount: 0,
      textScale: 1,
    }),
  );
}

async function createItem(
  name: string,
  parent: string,
  type: string,
  files: [string, Buffer][],
): Promise<{ id: string }> {
  const id = randomUUID();
  let doc: RootEntry | undefined;
  await commit(async (entries) => {
    await requireFolder(entries, parent);
    if (!doc) {
      const uploaded: FileEntry[] = [];
      for (const [ext, bytes] of [...files, ["metadata", newMetadata(name, parent, type)] as [string, Buffer]]) {
        uploaded.push(await putBlob(`${id}.${ext}`, bytes));
      }
      doc = await putDocument(id, uploaded);
    }
    return [...entries, doc];
  });
  return { id };
}

export function createFolder(name: string, parent = ""): Promise<{ id: string }> {
  return createItem(name, parent, "CollectionType", [["content", Buffer.from("{}")]]);
}

const MAGIC = { pdf: "%PDF-", epub: "PK\u0003\u0004" };

export function decodeBase64(content: string, fileType: "pdf" | "epub"): Buffer {
  const compact = content.replace(/\s+/g, "");
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw invalid("content is not base64");
  }
  const bytes = Buffer.from(compact, "base64");
  if (bytes.subarray(0, MAGIC[fileType].length).toString("latin1") !== MAGIC[fileType]) {
    throw invalid(`content is not a ${fileType} file`);
  }
  return bytes;
}

export async function uploadDocument(input: {
  title: string;
  parent?: string;
  content: string;
  format: UploadFormat;
}): Promise<{ id: string }> {
  const { title, content, format } = input;
  let fileType: "pdf" | "epub";
  let bytes: Buffer;
  if (format === "markdown" || format === "html") {
    if (Buffer.byteLength(content) > MAX_UPLOAD_BYTES) throw invalid("content is larger than 20 MB");
    fileType = "pdf";
    bytes = Buffer.from(await renderPdf(title, format, content));
  } else {
    fileType = format;
    bytes = decodeBase64(content, format);
  }
  if (bytes.length > MAX_UPLOAD_BYTES) throw invalid("content is larger than 20 MB");
  return createItem(title, input.parent ?? "", "DocumentType", [
    [fileType, bytes],
    ["content", documentContent(fileType)],
  ]);
}

export async function moveDocument(input: {
  id: string;
  parent?: string;
  newName?: string;
}): Promise<{ id: string }> {
  const { id, parent, newName } = input;
  if (parent === undefined && newName === undefined) {
    throw invalid("parent or newName is required");
  }
  if (parent === "trash") throw invalid("parent cannot be trash");
  await commit(async (entries) => {
    const item = await readItem(entries, id);
    // An item in trash may be renamed, or restored by moving it out of trash.
    if (parent !== undefined) await requireFolder(entries, parent, id);
    // Same versioning bump as rmapi MoveEntry.
    const meta: Record<string, unknown> = {
      ...item.meta,
      version: item.version + 1,
      metadatamodified: true,
      lastModified: String(Date.now()),
    };
    if (parent !== undefined) meta.parent = parent;
    if (newName !== undefined) meta.visibleName = newName;
    const metaFile = await putBlob(`${id}.metadata`, Buffer.from(JSON.stringify(meta)));
    const doc = await putDocument(id, [
      ...item.files.filter((file) => !file.id.endsWith(".metadata")),
      metaFile,
    ], item.schema);
    return entries.map((entry) => (entry.id === id ? doc : entry));
  });
  return { id };
}
