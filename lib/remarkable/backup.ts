import { randomUUID } from "node:crypto";
import { get, put } from "@vercel/blob";
import { z } from "zod";
import { RemarkableError, findRmFile, isNotFound, mapLimit, pageIdsFromContent, type FileEntry } from ".";
import { parseRm } from "../rm";
import {
  getBytes,
  loadRoot,
  parseIndex,
  putBlob,
  putRoot,
  rootIndex,
  sha256,
  type RootEntry,
  type Schema,
} from "./write";

const MAX_BYTES = 50 * 1024 * 1024;
const FETCH_CONCURRENCY = 8;
const BACKUP_ID = /^\d{8}T\d{6}Z-[0-9a-f-]{36}$/;
const HEX = /^[0-9a-f]{64}$/;
const FILE_ID = /^[\w./-]{1,200}$/;
const blobOpts = { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/octet-stream" } as const;

const idList = (name: string) => (process.env[name] ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export const strokeWriteIds = () => idList("REMARKCP_STROKE_WRITE_IDS");
export const appendIds = () => idList("REMARKCP_APPEND_IDS");

// What a write may touch: the deployment allowlist and the one document type it is for.
export type Kind = { ids: () => string[]; fileType: "notebook" | "pdf"; enabled: string; only: string };
export const NOTEBOOKS: Kind = { ids: strokeWriteIds, fileType: "notebook", enabled: "stroke writes", only: "notebooks can be written" };
export const APPEND: Kind = { ids: appendIds, fileType: "pdf", enabled: "append", only: "PDF documents can be appended to" };

function invalid(message: string): RemarkableError {
  return new RemarkableError("invalid_input", 0, message);
}

// A second check behind tool registration. The message never names the list.
export function assertAllowed(id: string, kind: Kind = NOTEBOOKS): void {
  if (!kind.ids().includes(id)) throw invalid(`document not enabled for ${kind.enabled}`);
}

// One JSON line per write, restore or backup: ids, hashes, generation, outcome. Never page text.
export function logWrite(fields: Record<string, string | number | boolean | undefined>): void {
  console.log(JSON.stringify({ event: "remarkcp_stroke_write", ...fields }));
}

function blobEnabled(): void {
  if (!process.env.BLOB_STORE_ID) throw new RemarkableError("unconfigured", 0, "backup storage not configured");
}

// v4 hashes the body; v3 hashes the binary file hashes.
function docHash(schema: Schema, body: Buffer): string {
  if (schema === "4") return sha256(body);
  const hashes = body
    .toString()
    .split("\n")
    .slice(1)
    .filter(Boolean)
    .map((line) => Buffer.from(line.split(":")[0], "hex"));
  return sha256(Buffer.concat(hashes));
}

export type Snapshot = {
  root: { hash: string; generation: number; entries: RootEntry[] };
  entry: RootEntry;
  schema: Schema;
  docSchema: Buffer;
  files: FileEntry[];
  bytes: Map<string, Buffer>;
  content: Record<string, unknown>;
  pages: { page: number; pageId: string; rm: FileEntry | undefined }[];
};

function parseJson(bytes: Buffer): Record<string, unknown> {
  try {
    return JSON.parse(bytes.toString()) as Record<string, unknown>;
  } catch {
    throw new RemarkableError("unavailable", 0, "unreadable document metadata");
  }
}

// Reads the whole document from the cloud, checking every hash, for a document that is allowed.
export async function snapshotDocument(
  id: string,
  root?: Snapshot["root"],
  kind: Kind = NOTEBOOKS,
): Promise<Snapshot> {
  assertAllowed(id, kind);
  const current = root ?? (await loadRoot());
  const entry = current.entries.find((row) => row.id === id);
  if (!entry) throw new RemarkableError("not_found");
  const name = `${id}.docSchema`;
  const docSchema = await getBytes(entry.hash, name);
  const parsed = parseIndex(docSchema.toString().trim(), name, id);
  if (docHash(parsed.schema, docSchema) !== entry.hash) {
    throw new RemarkableError("unavailable", 0, "blob hash mismatch");
  }
  const files = parsed.entries.map(({ hash, id: fileId, size }) => ({ hash, id: fileId, size }));
  if (files.reduce((sum, f) => sum + f.size, 0) > MAX_BYTES) throw invalid("document is larger than 50 MB");
  const bytes = new Map<string, Buffer>();
  await mapLimit(files, FETCH_CONCURRENCY, async (file) => {
    const body = await getBytes(file.hash, file.id);
    if (sha256(body) !== file.hash) throw new RemarkableError("unavailable", 0, "blob hash mismatch");
    bytes.set(file.id, body);
  });
  const metaFile = files.find((f) => f.id.endsWith(".metadata"));
  const contentFile = files.find((f) => f.id.endsWith(".content"));
  const meta = metaFile ? parseJson(bytes.get(metaFile.id)!) : {};
  const content = contentFile ? parseJson(bytes.get(contentFile.id)!) : {};
  if (meta.type !== "DocumentType" || meta.deleted === true || content.fileType !== kind.fileType) {
    throw invalid(`only ${kind.only}`);
  }
  const pages = pageIdsFromContent(content, files).map((p, i) => ({
    page: i + 1,
    pageId: p.id,
    rm: findRmFile(files, p.id),
  }));
  return { root: current, entry, schema: parsed.schema, docSchema, files, bytes, content, pages };
}

const manifestShape = z.object({
  version: z.literal(1),
  backupId: z.string(),
  docId: z.string(),
  rootHash: z.string(),
  generation: z.number(),
  rootLine: z.object({ hash: z.string().regex(HEX), files: z.number(), size: z.number() }),
  schema: z.enum(["3", "4"]),
  files: z.array(z.object({ id: z.string().regex(FILE_ID), hash: z.string().regex(HEX), size: z.number() })),
});

type PageInfo = { page: number; pageId: string; rmHash: string | null; strokes: number | null };

function pageInfo(snap: Snapshot): PageInfo[] {
  return snap.pages.map(({ page, pageId, rm }) => {
    let strokes: number | null = null;
    if (rm) {
      try {
        strokes = parseRm(snap.bytes.get(rm.id)!).strokes.length;
      } catch {
        // a page this parser does not read has no count
      }
    }
    return { page, pageId, rmHash: rm?.hash ?? null, strokes };
  });
}

async function blobBytes(key: string): Promise<Buffer | null> {
  const res = await get(key, { access: "private", useCache: false });
  if (!res || res.statusCode !== 200) return null;
  return Buffer.from(await new Response(res.stream).arrayBuffer());
}

// Copies the document to private Blob. The manifest is written last, so one that
// exists lists only blobs that were saved.
export async function saveBackup(snap: Snapshot): Promise<{ backupId: string; pages: PageInfo[] }> {
  blobEnabled();
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const backupId = `${stamp}-${randomUUID()}`;
  const base = `backups/${backupId}`;
  await mapLimit(snap.files, FETCH_CONCURRENCY, (file) => put(`${base}/blobs/${file.hash}`, snap.bytes.get(file.id)!, blobOpts));
  await put(`${base}/blobs/${snap.entry.hash}`, snap.docSchema, blobOpts);
  const pages = pageInfo(snap);
  const manifest = Buffer.from(
    JSON.stringify({
      version: 1,
      backupId,
      createdAt: new Date().toISOString(),
      docId: snap.entry.id,
      rootHash: snap.root.hash,
      generation: snap.root.generation,
      rootLine: { hash: snap.entry.hash, files: snap.entry.files, size: snap.entry.size },
      schema: snap.schema,
      files: snap.files,
      pages,
    }),
  );
  await put(`${base}/manifest.json`, manifest, { ...blobOpts, contentType: "application/json" });
  const back = await blobBytes(`${base}/manifest.json`);
  if (!back || !back.equals(manifest)) throw new RemarkableError("unavailable", 0, "backup could not be verified");
  return { backupId, pages };
}

export async function backupDocument(id: string) {
  assertAllowed(id);
  const snap = await snapshotDocument(id);
  const { backupId, pages } = await saveBackup(snap);
  logWrite({ tool: "backup_document", docId: id, backupId, oldRootHash: snap.root.hash, generation: snap.root.generation, outcome: "saved" });
  return {
    backupId,
    rootHash: snap.root.hash,
    generation: snap.root.generation,
    docSchemaHash: snap.entry.hash,
    pages: pages.map(({ page, pageId, rmHash, strokes }) => ({ page, pageId, rmHash, strokes })),
  };
}

export type RestoreResult = {
  backupId: string;
  docId: string;
  restored: boolean;
  alreadyCurrent?: boolean;
  reason?: string;
  rootHash?: string;
  generation?: number;
  // false when the root was swapped but the read-back did not show the backed-up line
  verified?: boolean;
};

// Puts one document's backed-up line back into the CURRENT root; other lines are kept.
// With a guard, nothing is done if the document is no longer the line the write produced.
export async function restoreDocument(
  backupId: string,
  guard?: { expectDocHash: string },
  check?: (docId: string) => Promise<void>,
  kind: Kind = NOTEBOOKS,
): Promise<RestoreResult> {
  if (!BACKUP_ID.test(backupId)) throw invalid("invalid backupId");
  blobEnabled();
  const base = `backups/${backupId}`;
  const raw = await blobBytes(`${base}/manifest.json`);
  if (!raw) throw new RemarkableError("not_found", 0, "backup not found");
  let json: unknown;
  try {
    json = JSON.parse(raw.toString());
  } catch {
    json = null;
  }
  const parsed = manifestShape.safeParse(json);
  if (!parsed.success || parsed.data.backupId !== backupId) throw new RemarkableError("unavailable", 0, "unreadable backup");
  const manifest = parsed.data;
  const docId = manifest.docId;
  await check?.(docId);
  assertAllowed(docId, kind);
  const read = async (hash: string) => {
    const body = await blobBytes(`${base}/blobs/${hash}`);
    if (!body) throw new RemarkableError("unavailable", 0, "backup blob missing");
    return body;
  };
  const doc = await read(manifest.rootLine.hash);
  if (docHash(manifest.schema, doc) !== manifest.rootLine.hash) throw new RemarkableError("unavailable", 0, "blob hash mismatch");
  // A partial backup (add_image_page) leans on cloud blobs it does not hold: each must still be there.
  const held = new Set(manifest.files.map((f) => f.hash));
  const lines = parseIndex(doc.toString().trim(), `${docId}.docSchema`, docId).entries.filter((e) => !held.has(e.hash));
  const present = await mapLimit(lines, FETCH_CONCURRENCY, async (e) => {
    try {
      return sha256(await getBytes(e.hash, e.id)) === e.hash;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  });
  if (present.includes(false)) throw new RemarkableError("unavailable", 0, "backup incomplete");
  await mapLimit(manifest.files, FETCH_CONCURRENCY, async (file) => {
    const body = await read(file.hash);
    if (sha256(body) !== file.hash) throw new RemarkableError("unavailable", 0, "blob hash mismatch");
    await putBlob(file.id, body);
  });
  await putBlob(`${docId}.docSchema`, doc, manifest.rootLine.hash);
  const target: RootEntry = { id: docId, ...manifest.rootLine };
  const log = (outcome: string, extra: Record<string, string | number> = {}) =>
    logWrite({ tool: "restore_document", docId, backupId, outcome, ...extra });
  for (let attempt = 1; attempt <= 2; attempt++) {
    const root = await loadRoot();
    const cur = root.entries.find((e) => e.id === docId);
    if (!cur) throw new RemarkableError("not_found", 0, "document no longer in root");
    if (guard && cur.hash !== guard.expectDocHash) {
      log("doc_changed", { oldRootHash: root.hash });
      return { backupId, docId, restored: false, reason: "doc_changed" };
    }
    if (cur.hash === target.hash) {
      log("already_current", { oldRootHash: root.hash });
      return { backupId, docId, restored: true, alreadyCurrent: true, rootHash: root.hash, generation: root.generation };
    }
    const entries = root.entries.map((e) => (e.id === docId ? target : e));
    const { hash } = await putBlob("root.docSchema", rootIndex(entries));
    const generation = await putRoot(hash, root.generation);
    if (generation === null) {
      log("conflict_412", { attempt, oldRootHash: root.hash });
      continue;
    }
    const after = (await loadRoot()).entries.find((e) => e.id === docId);
    const verified = after?.hash === target.hash;
    log(verified ? "restored" : "restored_unverified", { attempt, oldRootHash: root.hash, newRootHash: hash, generation });
    return { backupId, docId, restored: true, verified, rootHash: hash, generation };
  }
  throw new RemarkableError("unavailable", 412, "generation conflict; restore not committed");
}
