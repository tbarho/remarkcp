import { randomUUID } from "node:crypto";
import type { PdfBackground } from "./pdf-render";
import { getSql, hashRmBytes, storedOcr } from "../page-index";
import { RmError, parseRm, strokesToSvg, type RmStroke, type RmText } from "../rm";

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
  | "ambiguous"
  | "invalid_input"
  | "forbidden";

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
  hash: string;
  name: string;
  type: string;
  parent: string;
  lastModified: string | null;
  fileType: string;
  files: FileEntry[];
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

// takes a blob hash (null = root), never a URL, so the user token only goes to the storage host
async function storageGet(
  hash: string | null,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const url = hash === null ? ROOT_URL : blobUrl(hash);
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

export async function listDocumentFiles(
  hash: string,
  id: string,
): Promise<FileEntry[]> {
  const res = await storageGet(hash, {
    "rm-filename": `${id}.docSchema`,
  });
  return parseIndex(await res.text());
}

export async function mapLimit<T, R>(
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

export async function loadRootIndex(): Promise<FileEntry[]> {
  const rootRes = await storageGet(null);
  let root: { hash?: string };
  try {
    root = JSON.parse(await rootRes.text()) as { hash?: string };
  } catch {
    throw new RemarkableError("unavailable");
  }
  if (!root.hash) throw new RemarkableError("unavailable");
  const indexRes = await storageGet(root.hash, {
    "rm-filename": "root.docSchema",
  });
  return parseIndex(await indexRes.text());
}

export async function listDocuments(): Promise<Document[]> {
  return (await listLibrary()).documents;
}

// complete is false when any root entry could not be read (404 or unparseable);
// deleted entries do not count against it.
export async function listLibrary(): Promise<{
  documents: Document[];
  complete: boolean;
}> {
  const loaded = await mapLimit(
    await loadRootIndex(),
    LIST_CONCURRENCY,
    loadDocument,
  );
  return {
    documents: loaded.filter(
      (doc): doc is Document => doc !== null && doc !== "deleted",
    ),
    complete: loaded.every((doc) => doc !== null),
  };
}

export function isNotFound(err: unknown): boolean {
  return err instanceof RemarkableError && err.status === 404;
}

export async function loadDocument(
  entry: FileEntry,
): Promise<Document | "deleted" | null> {
  let files: FileEntry[];
  try {
    const res = await storageGet(entry.hash, {
      "rm-filename": `${entry.id}.docSchema`,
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
    const metaRes = await storageGet(metaEntry.hash, {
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
  if (metadata.deleted === true) return "deleted";

  const type =
    typeof metadata.type === "string" ? metadata.type : "DocumentType";
  return {
    id: entry.id,
    hash: entry.hash,
    name:
      typeof metadata.visibleName === "string"
        ? metadata.visibleName
        : entry.id,
    type,
    parent: typeof metadata.parent === "string" ? metadata.parent : "",
    lastModified: parseLastModified(metadata.lastModified),
    // shortcut: infer fileType from blob names only, fetch .content if a new source type appears
    fileType: inferFileType(type, files),
    files,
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

export function isFolder(doc: Document): boolean {
  return doc.type === "CollectionType";
}

function indexById(docs: Document[]): Map<string, Document> {
  return new Map(docs.map((doc) => [doc.id, doc]));
}

// shortcut: deleted items never leave listDocuments; includeTrash only covers parent=trash
export function isTrashed(doc: Document, byId: Map<string, Document>): boolean {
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

const PAGE_CAP = 20;
const OCR_CONCURRENCY = 4;
const STORED_OCR_TIMEOUT_MS = 3000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BLOB = 50 * 1024 * 1024;
// Source PDF blobs are routinely larger than ink files. 200 MiB fits a Vercel
// Hobby function (2 GB memory) with room for pdf.js, which holds the file plus its own copy.
const MAX_SOURCE_BLOB = 200 * 1024 * 1024;

export type ReadHighlight = {
  text: string;
  color: string;
  page: number;
};

export type ReadPage = {
  page: number;
  text: string;
  // "ocr" when the text comes from vision OCR of an image-only PDF page
  source?: "ocr";
  highlights: ReadHighlight[];
};

export type ReadDocument = {
  id: string;
  name: string;
  fileType: string;
  pageCount: number;
  pages: ReadPage[];
  truncated?: true;
  nextPage?: number;
  message?: string;
};

export async function getFile(file: FileEntry): Promise<Uint8Array> {
  const cap = /\.pdf$/.test(file.id) ? MAX_SOURCE_BLOB : MAX_BLOB;
  if (Number.isFinite(file.size) && file.size > cap) {
    throw new RemarkableError("unavailable", 0, "file too large");
  }
  const res = await storageGet(file.hash, { "rm-filename": file.id });
  try {
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    // A body that drops mid-download is a cloud failure, like a failed fetch.
    throw new RemarkableError("unavailable");
  }
}

function pageRange(
  spec: string | undefined,
  pageCount: number,
): { pages: number[]; truncated?: true; nextPage?: number } {
  let start = 1;
  let end = pageCount;
  if (spec) {
    const dash = spec.indexOf("-");
    if (dash === -1) {
      start = Number(spec);
      end = start;
    } else {
      start = Number(spec.slice(0, dash));
      end = Number(spec.slice(dash + 1));
    }
  }
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 1 ||
    end < start
  ) {
    throw new RemarkableError("invalid_input", 0, "invalid pages");
  }
  if (start > pageCount) return { pages: [] };
  const wanted = Math.min(end, pageCount);
  const capped = Math.min(wanted, start + PAGE_CAP - 1);
  const pages: number[] = [];
  for (let n = start; n <= capped; n++) pages.push(n);
  if (capped < wanted) return { pages, truncated: true, nextPage: capped + 1 };
  return { pages };
}

type PageRef = { id: string; pdfPage: number | null };

function pageDeleted(row: object): boolean {
  if (!("deleted" in row)) return false;
  const d = (row as { deleted?: unknown }).deleted;
  if (d == null) return false;
  if (d === true || d === 1) return true;
  if (typeof d === "object" && "value" in d) {
    return Boolean((d as { value: unknown }).value);
  }
  return Boolean(d);
}

export function pageIdsFromContent(
  content: Record<string, unknown>,
  files: FileEntry[],
): PageRef[] {
  const cPages = content.cPages;
  if (cPages && typeof cPages === "object") {
    const rows = (cPages as { pages?: unknown }).pages;
    if (Array.isArray(rows)) {
      const pages = rows.filter(
        (row): row is {
          id: string;
          idx?: { value?: unknown };
          redir?: { value?: unknown };
        } =>
          !!row &&
          typeof row === "object" &&
          typeof (row as { id?: unknown }).id === "string" &&
          !pageDeleted(row),
      );
      pages.sort((a, b) => {
        const av = a.idx?.value;
        const bv = b.idx?.value;
        if (typeof av === "number" && typeof bv === "number") {
          return av < bv ? -1 : av > bv ? 1 : 0;
        }
        const as = String(av ?? "");
        const bs = String(bv ?? "");
        return as < bs ? -1 : as > bs ? 1 : 0;
      });
      return pages.map((row) => ({
        id: row.id,
        pdfPage: typeof row.redir?.value === "number" ? row.redir.value + 1 : null,
      }));
    }
  }
  const pages = content.pages;
  if (Array.isArray(pages) && pages.every((id) => typeof id === "string")) {
    const map = content.redirectionPageMap;
    const mapped = Array.isArray(map) && map.length === pages.length && map.every((n) => typeof n === "number" && Number.isInteger(n));
    return pages.map((id, i) => ({ id, pdfPage: mapped ? (map[i] >= 0 ? map[i] + 1 : null) : i + 1 }));
  }
  return files
    .filter((file) => file.id.endsWith(".rm"))
    .map((file) => ({ id: file.id.slice(0, -3), pdfPage: null as number | null }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

export async function pdfPageText(
  pdf: {
    getPage: (n: number) => Promise<{
      getTextContent: () => Promise<{ items: unknown[] }>;
    }>;
  },
  n: number,
): Promise<string> {
  const content = await (await pdf.getPage(n)).getTextContent();
  return content.items
    .map((item) => {
      if (!item || typeof item !== "object" || !("str" in item)) return "";
      const row = item as { str?: unknown; hasEOL?: boolean };
      if (typeof row.str !== "string") return "";
      return row.hasEOL ? `${row.str}\n` : row.str;
    })
    .join("")
    .replace(/\u0000/g, "") // Postgres text cannot hold NUL
    .trimEnd();
}

// extraText: PDF text or OCR text (PDF page OCR, or notebook handwriting from the page index).
function combineText(
  fileType: string,
  extraText: string,
  rmText: string,
): string {
  if (fileType === "epub") return "";
  // Notebooks: typed text, then handwriting OCR (the OCR render is strokes only).
  const parts = fileType === "pdf" ? [extraText, rmText] : [rmText, extraText];
  return parts.filter(Boolean).join("\n");
}

export function findRmFile(files: FileEntry[], pageId: string): FileEntry | undefined {
  return (
    files.find((file) => file.id === `${pageId}.rm`) ??
    files.find((file) => file.id.endsWith(`/${pageId}.rm`))
  );
}

async function resolveDocument(id: string): Promise<{
  name: string;
  fileType: string;
  files: FileEntry[];
  ids: PageRef[];
  content: Record<string, unknown>;
}> {
  const entry = (await loadRootIndex()).find((row) => row.id === id);
  if (!entry) throw new RemarkableError("not_found");
  const files = await listDocumentFiles(entry.hash, entry.id);
  const metaEntry = files.find((file) => file.id.endsWith(".metadata"));
  if (!metaEntry) throw new RemarkableError("not_found");
  let metadata: Record<string, unknown>;
  try {
    metadata = JSON.parse(
      new TextDecoder().decode(await getFile(metaEntry)),
    ) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof RemarkableError) throw err;
    throw new RemarkableError("unavailable");
  }
  if (metadata.deleted === true) throw new RemarkableError("not_found");
  const type =
    typeof metadata.type === "string" ? metadata.type : "DocumentType";
  if (type === "CollectionType") throw new RemarkableError("not_found");
  const name =
    typeof metadata.visibleName === "string" ? metadata.visibleName : id;
  const fileType = inferFileType(type, files);

  const contentEntry = files.find((file) => file.id.endsWith(".content"));
  let content: Record<string, unknown> = {};
  if (contentEntry) {
    try {
      content = JSON.parse(
        new TextDecoder().decode(await getFile(contentEntry)),
      ) as Record<string, unknown>;
    } catch (err) {
      if (err instanceof RemarkableError) throw err;
      throw new RemarkableError("unavailable");
    }
  }

  return {
    name,
    fileType,
    files,
    ids: pageIdsFromContent(content, files),
    content,
  };
}

// Page-index asset of a PDF page: the cPages page id, or pdf-<n> for a PDF never opened on
// the device (no page ids). null when the id may not be used as a storage key.
export function pdfAssetId(docId: string, pageId: string | undefined, pdfPage: number): string | null {
  if (pageId === undefined) return `${docId}/pdf-${pdfPage}`;
  return UUID.test(pageId) ? `${docId}/${pageId}` : null;
}

export async function readDocument(
  id: string,
  pages?: string,
): Promise<ReadDocument> {
  const { name, fileType, files, ids, content } = await resolveDocument(id);
  let pdf: Awaited<ReturnType<typeof import("unpdf")["getDocumentProxy"]>> | null =
    null;
  try {
    if (fileType === "pdf") {
      // inferFileType says pdf only when a .pdf file exists
      const pdfFile = files.find((file) => file.id.endsWith(".pdf"))!;
      try {
        const { getDocumentProxy } = await import("unpdf");
        pdf = await getDocumentProxy(await getFile(pdfFile));
      } catch (err) {
        if (err instanceof RemarkableError) throw err;
        throw new RemarkableError("unavailable");
      }
    }

    const pageCount =
      ids.length ||
      pdf?.numPages ||
      (typeof content.pageCount === "number" ? content.pageCount : 0);
    const { pages: selected, truncated, nextPage } = pageRange(pages, pageCount);

    // A PDF never opened on the device has no page ids: page n is PDF page n.
    const pdfPageOf = (n: number) => (ids.length ? ids[n - 1]?.pdfPage : n);

    const parsedPages = await mapLimit(selected, LIST_CONCURRENCY, async (n) => {
      const pageId = ids[n - 1]?.id;
      const rm = pageId ? findRmFile(files, pageId) : undefined;
      if (!rm) return { text: "", highlights: [] as { text: string; color: string }[], strokes: [] as RmStroke[], rootText: null };
      try {
        const bytes = await getFile(rm);
        // Notebook pages: the page index keys a page's OCR by the hash of its .rm bytes.
        return { ...parseRm(bytes), ...(fileType === "notebook" ? { sha256: hashRmBytes(bytes) } : {}) };
      } catch (err) {
        if (err instanceof RmError) throw new RemarkableError("unavailable");
        throw err;
      }
    });

    const pdfByPage = new Map<number, string>();
    if (pdf) {
      const want = new Set<number>();
      for (const n of selected) {
        const p = pdfPageOf(n);
        if (p && p >= 1 && p <= pdf.numPages) want.add(p);
      }
      for (const p of want) {
        try {
          pdfByPage.set(p, await pdfPageText(pdf, p));
        } catch {
          throw new RemarkableError("unavailable");
        }
      }
    }

    // Image-only PDF pages: OCR the render (PDF background plus ink). null = could not.
    const ocrByIndex = new Map<number, string | null>();
    if (pdf) {
      const doc = pdf;
      const empty = selected.flatMap((n, i) => {
        const p = pdfPageOf(n);
        return p && p >= 1 && p <= doc.numPages && !pdfByPage.get(p)?.trim() ? [{ i, n, p }] : [];
      });
      const sql = empty.length > 0 ? getSql() : null;
      if (empty.length > 0 && !sql) {
        // No database: nothing to cache or store, so skip the render too.
        for (const { i } of empty) ocrByIndex.set(i, null);
      }
      if (sql) {
        const { ocrRenderedPage } = await import("./pdf-ocr");
        const { rasterizePdfPage } = await import("./pdf-render");
        await mapLimit(empty, OCR_CONCURRENCY, async ({ i, n, p }) => {
          try {
            const png = await composePng(parsedPages[i].strokes, await rasterizePdfPage(doc, p));
            const assetId = pdfAssetId(id, ids[n - 1]?.id, p);
            ocrByIndex.set(i, await ocrRenderedPage(sql, png, assetId ? { assetId, notebookId: id } : null));
          } catch (err) {
            console.warn(
              "read_document: pdf page render failed",
              err instanceof Error ? err.name : "unknown",
            );
            ocrByIndex.set(i, null);
          }
        });
      }
    }

    // Notebook handwriting: the ocr layer /api/index stored for these exact .rm bytes.
    // Read only; a page edited since the last index pass has a new hash and no text yet.
    // Page ids that are not UUIDs are never indexed (same rule as /api/index).
    const indexed = selected.flatMap((n, i) => {
      const sha256 = parsedPages[i].sha256;
      const pageId = ids[n - 1]?.id;
      return sha256 && pageId && UUID.test(pageId) ? [{ i, assetId: `${id}/${pageId}`, sha256 }] : [];
    });
    const indexSql = indexed.length > 0 ? getSql() : null;
    if (indexSql) {
      // Bounded: an unreachable database must not stall a read that only wants extra text.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const stored = await Promise.race([
          storedOcr(indexSql, indexed.map(({ assetId, sha256 }) => ({ assetId, sha256 }))),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })),
              STORED_OCR_TIMEOUT_MS,
            );
            timer.unref();
          }),
        ]);
        for (const { i, assetId } of indexed) ocrByIndex.set(i, stored.get(assetId) ?? "");
      } catch (err) {
        console.warn("read_document: stored ocr lookup failed", err instanceof Error ? err.name : "unknown");
        // Unknown is not blank: report it like a failed PDF page OCR.
        for (const { i } of indexed) ocrByIndex.set(i, null);
      } finally {
        clearTimeout(timer);
      }
    }
    const ocrFailed = [...ocrByIndex.values()].some((text) => text === null);

    const out: ReadPage[] = selected.map((n, i) => {
      const parsed = parsedPages[i];
      const pdfN = pdfPageOf(n);
      const ocrText = ocrByIndex.get(i) || "";
      return {
        page: n,
        text: combineText(fileType, (pdfN && pdfByPage.get(pdfN)) || ocrText, parsed.text),
        ...(ocrText ? { source: "ocr" as const } : {}),
        highlights: parsed.highlights.map((highlight) => ({
          ...highlight,
          page: n,
        })),
      };
    });

    return {
      id,
      name,
      fileType,
      pageCount,
      pages: out,
      ...(truncated ? { truncated, nextPage } : {}),
      ...(fileType === "epub"
        ? { message: "EPUB text extraction is unsupported" }
        : ocrFailed
          ? { message: "some pages could not be OCRed" }
          : {}),
    };
  } finally {
    await pdf?.loadingTask.destroy();
  }
}

export async function composePng(
  strokes: RmStroke[],
  background: PdfBackground | null,
  text: RmText | null = null,
): Promise<Uint8Array> {
  const { svgToPng } = await import("../rm/png");
  return svgToPng(strokesToSvg(strokes, background ?? undefined, text));
}

export async function renderPage(
  id: string,
  page: number,
): Promise<{ png: Uint8Array; text: string }> {
  if (!Number.isInteger(page) || page < 1) {
    throw new RemarkableError("invalid_input", 0, "invalid page");
  }
  const { name, fileType, files, ids, content } = await resolveDocument(id);
  // inferFileType says pdf only when a .pdf file exists
  const pdfFile = files.find((file) => file.id.endsWith(".pdf"))!;
  // A PDF never opened on the device has no page ids: page n is PDF page n, and the PDF sets the count.
  let pdfBytes: Uint8Array | null = null;
  let pdfPages = 0;
  if (fileType === "pdf" && !ids.length) {
    try {
      pdfBytes = await getFile(pdfFile);
      const { getDocumentProxy } = await import("unpdf");
      const doc = await getDocumentProxy(pdfBytes.slice());
      pdfPages = doc.numPages;
      await doc.loadingTask.destroy();
    } catch (err) {
      if (err instanceof RemarkableError) throw err;
      throw new RemarkableError("unavailable");
    }
  }
  const pageCount =
    ids.length ||
    pdfPages ||
    (typeof content.pageCount === "number" ? content.pageCount : 0);
  if (page > pageCount) {
    throw new RemarkableError("invalid_input", 0, "invalid page");
  }
  const pageId = ids[page - 1]?.id;
  const rm = pageId ? findRmFile(files, pageId) : undefined;
  let strokes: RmStroke[] = [];
  let rootText: RmText | null = null;
  try {
    if (rm) ({ strokes, rootText } = parseRm(await getFile(rm)));
    // shortcut: the source PDF is downloaded on every render; cache it if renders get slow
    const pdfPage = ids.length ? ids[page - 1]?.pdfPage : page;
    const background =
      fileType === "pdf" && pdfPage
        ? await (await import("./pdf-render")).renderPdfBackground(pdfBytes ?? (await getFile(pdfFile)), pdfPage)
        : null;
    return {
      png: await composePng(strokes, background, rootText),
      text:
        fileType === "epub"
          ? `${name} page ${page}. Book text is not included.`
          : `${name} page ${page}`,
    };
  } catch (err) {
    if (err instanceof RmError) {
      throw new RemarkableError(err.code, 0, err.message);
    }
    if (err instanceof RemarkableError) throw err;
    console.warn(
      "render_page: render failed",
      err instanceof Error ? `${err.name}: ${err.message}` : "unknown",
    );
    throw new RemarkableError("unavailable", 0, "render failed");
  }
}
