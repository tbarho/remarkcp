import { randomUUID } from "node:crypto";

const AUTH_HOST = "https://webapp-prod.cloud.remarkable.engineering";
const DEVICE_TOKEN_URL = `${AUTH_HOST}/token/json/2/device/new`;
const USER_TOKEN_URL = `${AUTH_HOST}/token/json/2/user/new`;
const STORAGE_ORIGIN = "https://internal.cloud.remarkable.com";
const ROOT_URL = `${STORAGE_ORIGIN}/sync/v4/root`;
const FILES_URL = `${STORAGE_ORIGIN}/sync/v3/files`;
const BLOB_HASH = /^[0-9a-f]{64}$/;
const LIST_CONCURRENCY = 8;

export type RemarkableErrorClass =
  | "unconfigured"
  | "unauthorized"
  | "unavailable"
  | "not_found"
  | "ambiguous";

export class RemarkableError extends Error {
  constructor(
    readonly code: RemarkableErrorClass,
    readonly status = 0,
    message: string = code,
  ) {
    super(message);
    this.name = "RemarkableError";
  }
}

export type Document = {
  id: string;
  name: string;
  type: string;
  parent: string;
  lastModified: string | null;
  fileType: string;
};

export type ListedItem = {
  id: string;
  name: string;
  type: "folder" | "document";
  fileType: string;
  path: string;
  lastModified: string | null;
};

export type FileEntry = {
  hash: string;
  id: string;
  size: number;
};

// User token is cached in memory per warm instance only.
let cachedUserToken: string | undefined;
let pendingUserToken: Promise<string> | undefined;

export function resetRemarkableClient(): void {
  cachedUserToken = undefined;
  pendingUserToken = undefined;
}

function deviceToken(): string {
  const token = process.env.REMARKABLE_TOKEN;
  if (!token) throw new RemarkableError("unconfigured");
  return token;
}

function blobUrl(hash: string): string {
  if (!BLOB_HASH.test(hash)) throw new RemarkableError("unavailable");
  return `${FILES_URL}/${hash}`;
}

async function send(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new RemarkableError("unavailable");
  }
}

function httpError(res: Response): never {
  throw new RemarkableError(
    res.status === 401 ? "unauthorized" : "unavailable",
    res.status,
  );
}

async function readOk(res: Response): Promise<string> {
  if (!res.ok) httpError(res);
  return (await res.text()).trim();
}

export async function registerDevice(oneTimeCode: string): Promise<string> {
  const res = await send(DEVICE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code: oneTimeCode,
      deviceDesc: "desktop-linux",
      deviceID: randomUUID(),
    }),
  });
  const token = await readOk(res);
  if (!token) throw new RemarkableError("unavailable");
  return token;
}

export async function exchangeUserToken(): Promise<string> {
  if (cachedUserToken) return cachedUserToken;
  if (!pendingUserToken) {
    pendingUserToken = requestUserToken().finally(() => {
      pendingUserToken = undefined;
    });
  }
  return pendingUserToken;
}

async function requestUserToken(): Promise<string> {
  const res = await send(USER_TOKEN_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${deviceToken()}` },
  });
  const token = await readOk(res);
  if (!token) throw new RemarkableError("unavailable");
  cachedUserToken = token;
  return token;
}

async function storageGet(
  url: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  if (!url.startsWith(`${STORAGE_ORIGIN}/`)) {
    throw new RemarkableError("unavailable");
  }

  const get = (userToken: string) =>
    send(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${userToken}`, ...extraHeaders },
    });

  let res = await get(await exchangeUserToken());
  if (res.status === 401) {
    cachedUserToken = undefined;
    res = await get(await exchangeUserToken());
  }
  if (!res.ok) httpError(res);
  return res;
}

function parseIndex(text: string): FileEntry[] {
  const lines = text.trim().split("\n");
  const schema = lines[0];
  if (schema !== "3" && schema !== "4") {
    throw new RemarkableError("unavailable");
  }
  const entries: FileEntry[] = [];
  for (const line of lines.slice(1)) {
    const parts = line.split(":");
    if (parts.length < 5) continue;
    entries.push({
      hash: parts[0],
      id: parts[2],
      size: Number(parts[4]),
    });
  }
  return entries;
}

export async function listDocumentFiles(hash: string): Promise<FileEntry[]> {
  const res = await storageGet(blobUrl(hash), {
    "rm-filename": "index",
  });
  return parseIndex(await res.text());
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

export async function listDocuments(): Promise<Document[]> {
  const rootRes = await storageGet(ROOT_URL);
  let root: { hash?: string };
  try {
    root = JSON.parse(await rootRes.text()) as { hash?: string };
  } catch {
    throw new RemarkableError("unavailable");
  }
  if (!root.hash) throw new RemarkableError("unavailable");

  const indexRes = await storageGet(blobUrl(root.hash), {
    "rm-filename": "root.docSchema",
  });
  const loaded = await mapLimit(
    parseIndex(await indexRes.text()),
    LIST_CONCURRENCY,
    loadDocument,
  );
  return loaded.filter((doc): doc is Document => doc !== null);
}

function isNotFound(err: unknown): boolean {
  return err instanceof RemarkableError && err.status === 404;
}

async function loadDocument(entry: FileEntry): Promise<Document | null> {
  let files: FileEntry[];
  try {
    const res = await storageGet(blobUrl(entry.hash), {
      "rm-filename": "index",
    });
    try {
      files = parseIndex(await res.text());
    } catch {
      return null;
    }
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
  const metaEntry = files.find((file) => file.id.endsWith(".metadata"));
  if (!metaEntry) return null;

  let metadata: Record<string, unknown>;
  try {
    const metaRes = await storageGet(blobUrl(metaEntry.hash), {
      "rm-filename": metaEntry.id,
    });
    try {
      metadata = JSON.parse(await metaRes.text()) as Record<string, unknown>;
    } catch {
      return null;
    }
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
  if (metadata.deleted === true) return null;

  const type =
    typeof metadata.type === "string" ? metadata.type : "DocumentType";
  return {
    id: entry.id,
    name:
      typeof metadata.visibleName === "string"
        ? metadata.visibleName
        : entry.id,
    type,
    parent: typeof metadata.parent === "string" ? metadata.parent : "",
    lastModified: parseLastModified(metadata.lastModified),
    // shortcut: infer fileType from blob names only, fetch .content if a new source type appears
    fileType: inferFileType(type, files),
  };
}

function parseLastModified(value: unknown): string | null {
  if (value == null || value === "") return null;
  const ms = Number(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function inferFileType(type: string, files: FileEntry[]): string {
  if (type === "CollectionType") return "";
  if (files.some((file) => file.id.endsWith(".pdf"))) return "pdf";
  if (files.some((file) => file.id.endsWith(".epub"))) return "epub";
  return "notebook";
}

function isFolder(doc: Document): boolean {
  return doc.type === "CollectionType";
}

function indexById(docs: Document[]): Map<string, Document> {
  return new Map(docs.map((doc) => [doc.id, doc]));
}

// shortcut: deleted items never leave listDocuments; includeTrash only covers parent=trash
function isTrashed(doc: Document, byId: Map<string, Document>): boolean {
  const seen = new Set<string>();
  let current: Document | undefined = doc;
  while (current) {
    if (current.parent === "trash") return true;
    if (seen.has(current.id)) return false;
    seen.add(current.id);
    current = byId.get(current.parent);
  }
  return false;
}

function documentPath(doc: Document, byId: Map<string, Document>): string {
  const names: string[] = [];
  const seen = new Set<string>();
  let current: Document | undefined = doc;
  while (current) {
    if (seen.has(current.id)) break;
    seen.add(current.id);
    names.unshift(current.name);
    if (!current.parent || current.parent === "trash") {
      if (current.parent === "trash") names.unshift("trash");
      break;
    }
    current = byId.get(current.parent);
  }
  return `/${names.join("/")}`;
}

function toListed(doc: Document, byId: Map<string, Document>): ListedItem {
  return {
    id: doc.id,
    name: doc.name,
    type: isFolder(doc) ? "folder" : "document",
    fileType: doc.fileType,
    path: documentPath(doc, byId),
    lastModified: doc.lastModified,
  };
}

function sortListed(items: ListedItem[]): ListedItem[] {
  return items.sort((a, b) => {
    if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function folderChild(
  docs: Document[],
  parent: string,
  segment: string,
): Document {
  const siblings = docs.filter((doc) => isFolder(doc) && doc.parent === parent);
  const exact = siblings.filter((doc) => doc.name === segment);
  const candidates =
    exact.length > 0
      ? exact
      : siblings.filter(
          (doc) => doc.name.toLowerCase() === segment.toLowerCase(),
        );
  if (candidates.length === 0) throw new RemarkableError("not_found");
  if (candidates.length > 1) {
    const ids = candidates.map((doc) => doc.id).sort();
    throw new RemarkableError("ambiguous", 0, `ambiguous ${ids.join(" ")}`);
  }
  return candidates[0];
}

function folderId(docs: Document[], folder?: string): string {
  if (!folder || folder === "/") return "";
  const trimmed = folder.replace(/\/+$/, "") || "/";
  if (trimmed === "trash" || trimmed === "/trash") return "trash";

  const byId = indexById(docs);
  const asId = byId.get(folder);
  if (asId) {
    if (!isFolder(asId)) throw new RemarkableError("not_found");
    return asId.id;
  }

  const segments = trimmed.split("/").filter(Boolean);
  let parent = "";
  if (segments[0] === "trash") {
    parent = "trash";
    segments.shift();
  }
  for (const segment of segments) {
    parent = folderChild(docs, parent, segment).id;
  }
  return parent;
}

export function listFolder(
  docs: Document[],
  folder?: string,
  includeTrash = false,
): ListedItem[] {
  const byId = indexById(docs);
  const parent = folderId(docs, folder);
  return sortListed(
    docs
      .filter((doc) => doc.parent === parent)
      .filter((doc) => includeTrash || !isTrashed(doc, byId))
      .map((doc) => toListed(doc, byId)),
  );
}

function nameRank(name: string, needle: string): number {
  const lower = name.toLowerCase();
  if (lower === needle) return 0;
  if (lower.startsWith(needle)) return 1;
  return 2;
}

export function searchDocuments(
  docs: Document[],
  query: string,
  options: { type?: "folder" | "document"; limit?: number } = {},
): ListedItem[] {
  const byId = indexById(docs);
  const needle = query.toLowerCase();
  const limit = Math.min(options.limit ?? 25, 100);
  return docs
    .filter((doc) => !isTrashed(doc, byId))
    .filter((doc) => doc.name.toLowerCase().includes(needle))
    .filter((doc) => {
      if (!options.type) return true;
      return (isFolder(doc) ? "folder" : "document") === options.type;
    })
    .map((doc) => toListed(doc, byId))
    .sort((a, b) => {
      const rank = nameRank(a.name, needle) - nameRank(b.name, needle);
      if (rank !== 0) return rank;
      if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
      return a.name.localeCompare(b.name);
    })
    .slice(0, limit);
}

export async function checkConnection(): Promise<{
  connected: boolean;
  error: RemarkableErrorClass | null;
}> {
  try {
    await exchangeUserToken();
    return { connected: true, error: null };
  } catch (err) {
    const error =
      err instanceof RemarkableError ? err.code : "unavailable";
    return { connected: false, error };
  }
}
