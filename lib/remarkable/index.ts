import { randomUUID } from "node:crypto";

const AUTH_HOST = "https://webapp-prod.cloud.remarkable.engineering";
const DEVICE_TOKEN_URL = `${AUTH_HOST}/token/json/2/device/new`;
const USER_TOKEN_URL = `${AUTH_HOST}/token/json/2/user/new`;
const STORAGE_ORIGIN = "https://internal.cloud.remarkable.com";
const ROOT_URL = `${STORAGE_ORIGIN}/sync/v4/root`;
const FILES_URL = `${STORAGE_ORIGIN}/sync/v3/files`;

export type RemarkableErrorClass =
  | "unconfigured"
  | "unauthorized"
  | "unavailable";

export class RemarkableError extends Error {
  constructor(readonly code: RemarkableErrorClass) {
    super(code);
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

export type FileEntry = {
  hash: string;
  id: string;
  size: number;
};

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

async function send(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new RemarkableError("unavailable");
  }
}

function classify(status: number): RemarkableErrorClass {
  return status === 401 ? "unauthorized" : "unavailable";
}

async function readOk(res: Response): Promise<string> {
  if (!res.ok) throw new RemarkableError(classify(res.status));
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
  if (!res.ok) throw new RemarkableError(classify(res.status));
  return res;
}

function parseIndex(text: string): FileEntry[] {
  const entries: FileEntry[] = [];
  for (const line of text.trim().split("\n").slice(1)) {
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
  const res = await storageGet(`${FILES_URL}/${hash}`, {
    "rm-filename": "index",
  });
  return parseIndex(await res.text());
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

  const indexRes = await storageGet(`${FILES_URL}/${root.hash}`, {
    "rm-filename": "root.docSchema",
  });
  const docs: Document[] = [];
  for (const entry of parseIndex(await indexRes.text())) {
    const doc = await loadDocument(entry);
    if (doc) docs.push(doc);
  }
  return docs;
}

async function loadDocument(entry: FileEntry): Promise<Document | null> {
  let files: FileEntry[];
  try {
    files = await listDocumentFiles(entry.hash);
  } catch {
    return null;
  }
  const metaEntry = files.find((file) => file.id.endsWith(".metadata"));
  if (!metaEntry) return null;

  let metadata: Record<string, unknown>;
  try {
    const metaRes = await storageGet(`${FILES_URL}/${metaEntry.hash}`, {
      "rm-filename": metaEntry.id,
    });
    metadata = JSON.parse(await metaRes.text()) as Record<string, unknown>;
  } catch {
    return null;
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
