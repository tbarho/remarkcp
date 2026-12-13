import { randomUUID } from "node:crypto";
import { z } from "zod";
import { RemarkableError, pageIdsFromContent, type FileEntry } from ".";
import { parseRm, strokesToSvg } from "../rm";
import { decodePng, imageStrokes } from "../rm/image";
import { nonWhitePixels } from "../rm/png";
import { encodeNewPage, scanV6, type Pt } from "../rm/write";
import { assertAllowed, logWrite, saveBackup, snapshotDocument, type Snapshot } from "./backup";
import { DEADLINE_MS, MAX_ATTEMPTS, invalid, restoreAfter, swapRoot, withBackupId } from "./stroke-write";
import { documentFiles, getBytes, loadRoot, putBlob, putDocument, sha256, sleep } from "./write";

const TOOL = "add_image_page";
// What an append changes, plus the metadata: the backup holds these and the docSchema. Existing
// .rm blobs are content addressed and untouched, so the old docSchema line restores the document.
const SMALL = /\.(content|metadata|pagedata)$/;

export type AddPageInput = { id: string; png: string; expectedPageCount: number };

const contentShape = z.looseObject({
  cPages: z.looseObject({
    pages: z
      .array(
        z.looseObject({
          id: z.string(),
          idx: z.looseObject({ value: z.string() }),
          template: z.looseObject({ value: z.string() }).optional(),
        }),
      )
      .min(1),
    uuids: z.array(z.looseObject({ first: z.guid(), second: z.number().int().min(1).max(0xffff).optional() })).min(1),
  }),
});

// A page index after every existing one. Keys compare as strings (pageIdsFromContent, the tablet's
// fractional index): bump a last letter below z, else extend the key.
export function nextIdx(values: string[]): string {
  const last = [...values].sort().at(-1)!;
  const c = last.at(-1);
  return c && c >= "a" && c < "z" ? last.slice(0, -1) + String.fromCharCode(c.charCodeAt(0) + 1) : `${last}n`;
}

// Highest counter of the author's "<author>:<n>" timestamps anywhere under v.
function maxStamp(v: unknown, author: number): number {
  if (typeof v !== "object" || v === null) return 0;
  let max = 0;
  for (const [k, x] of Object.entries(v)) {
    const m = k === "timestamp" && typeof x === "string" ? /^(\d+):(\d+)$/.exec(x) : null;
    max = Math.max(max, m ? (Number(m[1]) === author ? Number(m[2]) : 0) : maxStamp(x, author));
  }
  return max;
}

const entryOf = (name: string, bytes: Buffer): FileEntry => ({ hash: sha256(bytes), id: name, size: bytes.length });

type Built = {
  pageId: string;
  rmName: string;
  rm: Buffer;
  strokes: number;
  uploads: [string, Buffer][];
  files: FileEntry[];
  ids: string[];
};

// Pure: the new page, the new .content (and .pagedata), and the docSchema's file list.
function build(snap: Snapshot, strokes: Pt[][]): Built {
  const parsed = contentShape.safeParse(snap.content);
  if (!parsed.success) throw invalid("unsupported notebook content");
  const { pages, uuids } = parsed.data.cPages;
  const author = uuids[0].second ?? 1;
  const pageId = randomUUID();
  const rmName = `${snap.entry.id}/${pageId}.rm`;
  const rm = encodeNewPage(uuids[0].first.toLowerCase(), author, strokes);
  if (parseRm(rm).strokes.length !== strokes.length) throw new RemarkableError("unavailable", 0, "encode self-check failed");
  scanV6(rm);
  // zod only validates: existing entries go back as they came, key order and all
  const cPages = snap.content.cPages as { pages: typeof pages };
  const last = cPages.pages.at(-1)!;
  // fresh LWW stamps after every one this author has in .content
  const n = maxStamp(snap.content, author) + 1;
  const entry = {
    id: pageId,
    idx: { ...last.idx, timestamp: `${author}:${n}`, value: nextIdx(pages.map((p) => p.idx.value)) },
    ...(last.template ? { template: { ...last.template, timestamp: `${author}:${n + 1}`, value: "Blank" } } : {}),
  };
  const content: Record<string, unknown> = { ...snap.content, cPages: { ...cPages, pages: [...cPages.pages, entry] } };
  if (Array.isArray(snap.content.pages)) content.pages = [...snap.content.pages, pageId];
  if (typeof snap.content.pageCount === "number") content.pageCount = snap.content.pageCount + 1;
  const contentFile = snap.files.find((f) => f.id.endsWith(".content"))!;
  const raw = snap.bytes.get(contentFile.id)!.toString();
  const uploads: [string, Buffer][] = [
    [contentFile.id, Buffer.from(JSON.stringify(content, null, raw.includes("\n") ? 4 : undefined))],
    [rmName, rm],
  ];
  const pagedata = snap.files.find((f) => f.id.endsWith(".pagedata"));
  if (pagedata) {
    const text = snap.bytes.get(pagedata.id)!.toString();
    uploads.push([pagedata.id, Buffer.from(`${text}${text && !text.endsWith("\n") ? "\n" : ""}Blank\n`)]);
  }
  const changed = new Map(uploads.map(([name, bytes]) => [name, entryOf(name, bytes)]));
  return {
    pageId,
    rmName,
    rm,
    strokes: strokes.length,
    uploads,
    files: [...snap.files.map((f) => changed.get(f.id) ?? f), changed.get(rmName)!],
    ids: [...snap.pages.map((p) => p.pageId), pageId],
  };
}

type Verified = { ok: boolean; reason?: string; nonWhiteAfter: number | null };

async function readBack(id: string, docHash: string, b: Built) {
  const entry = (await loadRoot()).entries.find((e) => e.id === id);
  if (entry?.hash !== docHash) return null;
  const { files } = await documentFiles(entry);
  const content = files.find((f) => f.id === b.uploads[0][0])!;
  const ids = pageIdsFromContent(JSON.parse((await getBytes(content.hash, content.id)).toString()), files).map((p) => p.id);
  const rm = files.find((f) => f.id === b.rmName)!;
  return { files, ids, rm: await getBytes(rm.hash, rm.id) };
}

// Append-only check of the committed document: every old file with its old hash, the page order
// old ids then the new one, the new page's bytes and stroke count. A failed read is tried twice.
async function verify(id: string, docHash: string, old: FileEntry[], b: Built, newPageHash: string): Promise<Verified> {
  const fail = (reason: string): Verified => ({ ok: false, reason, nonWhiteAfter: null });
  let back: Awaited<ReturnType<typeof readBack>> | undefined;
  for (let i = 0; i < 2 && back === undefined; i++) {
    try {
      back = await readBack(id, docHash, b);
    } catch {
      // retried once
    }
  }
  if (back === undefined) return fail("error");
  if (back === null) return fail("doc_changed");
  const changed = new Set(b.uploads.map(([name]) => name));
  const kept = old.every((f) => changed.has(f.id) || back.files.some((g) => g.id === f.id && g.hash === f.hash));
  // a page with our hash is the page build parsed
  const strokes = sha256(back.rm) === newPageHash ? parseRm(back.rm).strokes : null;
  const ok =
    kept && back.files.length === old.length + 1 && back.ids.join() === b.ids.join() && strokes?.length === b.strokes;
  if (!ok) return fail("mismatch");
  let nonWhiteAfter: number | null = null;
  try {
    nonWhiteAfter = await nonWhitePixels(strokesToSvg(strokes!));
  } catch {
    // informational only
  }
  return { ok: true, nonWhiteAfter };
}

// Appends the PNG as a new last page of an allowlisted notebook, drawn as fine strokes. Never
// touches an existing page: only .content (and .pagedata), the docSchema and the root change.
export async function addImagePage(input: AddPageInput) {
  assertAllowed(input.id);
  const { id } = input;
  // refusals on the image come before any cloud read
  const started = Date.now();
  const image = await imageStrokes(decodePng(input.png));
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(attempt * 50 + Math.random() * 50);
    const root0 = await loadRoot();
    const snap = await snapshotDocument(id, root0, (f) => SMALL.test(f.id));
    const before = snap.pages.length;
    const log = (outcome: string, extra: Record<string, string | number | undefined> = {}) =>
      logWrite({ tool: TOOL, docId: id, oldRootHash: root0.hash, pageCount: before, attempt, outcome, ...extra });
    if (input.expectedPageCount !== before) {
      log("page_count_changed");
      throw invalid("page count changed");
    }
    // pure, so a refusal writes no backup
    const built = build(snap, image.strokes);
    const { backupId } = await saveBackup({ ...snap, files: snap.files.filter((f) => snap.bytes.has(f.id)), pages: [] });
    log("backed_up", { backupId, pageId: built.pageId });
    try {
      if (Date.now() - started > DEADLINE_MS) {
        log("deadline", { backupId });
        throw new RemarkableError("unavailable", 0, "deadline; nothing committed");
      }
      const newPageHash = sha256(built.rm);
      for (const [name, bytes] of built.uploads) await putBlob(name, bytes);
      const doc = await putDocument(id, built.files, snap.schema);
      const swapped = await swapRoot(id, root0, doc, (outcome) => log(outcome, { backupId }));
      if (!swapped) continue;
      const { newRootHash, generation } = swapped;
      log("committed", { backupId, pageId: built.pageId, strokes: built.strokes, newPageHash, newRootHash, generation });
      const v = await verify(id, doc.hash, snap.files, built, newPageHash);
      log(v.ok ? "verified" : "verify_failed", { backupId, reason: v.reason, newPageHash, generation });
      const { restored, restoreVerified } = await restoreAfter(v, backupId, doc.hash, () => log("restore_failed", { backupId }));
      return {
        backupId,
        pageId: built.pageId,
        page: before + 1,
        pageCountBefore: before,
        pageCountAfter: before + 1,
        attempts: attempt,
        strokes: built.strokes,
        imageWidth: image.width,
        imageHeight: image.height,
        newPageHash,
        oldRootHash: root0.hash,
        newRootHash,
        generation,
        nonWhiteAfter: v.nonWhiteAfter,
        verified: v.ok,
        reason: v.reason,
        restored,
        restoreVerified,
      };
    } catch (err) {
      throw withBackupId(err, backupId);
    }
  }
  logWrite({ tool: TOOL, docId: id, outcome: "gave_up" });
  throw new RemarkableError("unavailable", 412, "generation conflict; nothing committed after 3 attempts");
}
