import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PDFDocument } from "pdf-lib";
import { RemarkableError } from ".";
import { APPEND, assertAllowed, logWrite, saveBackup, snapshotDocument, type Snapshot } from "./backup";
import { addPngPage } from "./page-add";
import { DEADLINE_MS, MAX_ATTEMPTS, invalid, restoreAfter, swapRoot, withBackupId } from "./stroke-write";
import { MAX_UPLOAD_BYTES, decodeBase64, documentFiles, getBytes, loadRoot, putBlob, putDocument, sleep } from "./write";
import { MAX_PNG_BYTES } from "../rm/image";

export type AppendInput = { id: string; pdf?: string; png?: string; expectedPageCount: number };

type Row = { idx?: { value?: unknown } };
type Original = { value?: unknown; timestamp?: unknown };

// The next value of the tablet's "author:counter" last-writer-wins timestamp; anything else stays as it is.
function bumpTimestamp(ts: string): string {
  const m = /^(\d+):(\d+)$/.exec(ts);
  return m ? `${m[1]}:${Number(m[2]) + 1}` : ts;
}

// pdf-lib loads many broken files without complaint; counting pages is what fails on them.
async function load(bytes: Uint8Array): Promise<PDFDocument> {
  try {
    const doc = await PDFDocument.load(bytes);
    doc.getPageCount();
    return doc;
  } catch {
    throw invalid("unreadable or encrypted PDF");
  }
}

// A one page PDF made from exactly one of the inputs.
async function newPage({ pdf, png }: AppendInput): Promise<PDFDocument> {
  if (!pdf === !png) throw invalid("give exactly one of pdf or png");
  if (png) {
    const doc = await PDFDocument.create();
    await addPngPage(doc, png);
    return doc;
  }
  const bytes = decodeBase64(pdf!, "pdf");
  if (bytes.length > MAX_PNG_BYTES) throw invalid("pdf is larger than 3 MB");
  const doc = await load(bytes);
  if (doc.getPageCount() !== 1) throw invalid("pdf must have exactly one page");
  return doc;
}

// Adds page to the end of pdf; the old pages must come out in order and at their size.
async function merge(pdf: PDFDocument, page: PDFDocument): Promise<Buffer> {
  const size = (doc: PDFDocument) => doc.getPages().map((p) => p.getSize());
  const old = size(pdf);
  pdf.addPage((await pdf.copyPages(page, [0]))[0]);
  const bytes = Buffer.from(await pdf.save());
  const now = size(await load(bytes));
  if (now.length !== old.length + 1 || !isDeepStrictEqual(now.slice(0, -1), old)) {
    throw new RemarkableError("unavailable", 0, "merged PDF does not match the original");
  }
  return bytes;
}

// The key after top that sorts after every existing one: the last letter stepped up, so keys stay as long as they were;
// a last character that is not a-y (z, a digit, nothing) gets an "m" appended instead.
function nextIdx(top: string): string {
  const last = top.slice(-1);
  return last >= "a" && last < "z" ? top.slice(0, -1) + String.fromCharCode(last.charCodeAt(0) + 1) : `${top}m`;
}

// The page list the tablet writes back for an uploaded PDF: content.pages (page ids) and, when pages were inserted or
// reordered, redirectionPageMap (0-based PDF page per id, -1 for a note page). Both must cover every PDF page.
function growTablet(content: Record<string, unknown>, ids: string[], pdfPages: number, next: Record<string, unknown>) {
  const map = content.redirectionPageMap;
  const valid = (m: unknown[]) => {
    const seen = new Set<unknown>();
    return m.every((n) => Number.isInteger(n) && ((n as number) === -1 || ((n as number) >= 0 && (n as number) < pdfPages && !seen.has(n) && !!seen.add(n)))) && seen.size === pdfPages;
  };
  const ok = map === undefined ? ids.length === pdfPages : Array.isArray(map) && map.length === ids.length && valid(map);
  if (!ok) throw invalid("unsupported page list: the document's page list does not match its PDF");
  const pageId = randomUUID();
  const grown = { ...next, pages: [...ids, pageId] };
  return { content: map === undefined ? grown : { ...grown, redirectionPageMap: [...(map as number[]), pdfPages] }, pageId };
}

// .content for one more page. originalPageCount and cPages.original are the PDF's page count as the tablet last saw it;
// left behind, the tablet would "find" the new pages on sync and add a duplicate row for each. They move only where present.
// With cPages a new last row points at the new PDF page (redir is its 0-based number);
// its idx sorts after every existing one, deleted rows included. The reader shows exactly the page rows that are not deleted
// (or content.pages, or the ink files), so a page list that has no row for some PDF page would hide it: refused.
// A deleted row still covers its PDF page: that page stays hidden, as the user left it, but at least one row must be visible.
function grow(snap: Snapshot, pdfPages: number, pages: number) {
  const content = snap.content;
  const cPages = content.cPages as { pages?: unknown; original?: Original | null } | undefined;
  const orig = cPages?.original;
  const original =
    typeof orig?.value === "number"
      ? { ...orig, value: pdfPages + 1, ...(typeof orig.timestamp === "string" ? { timestamp: bumpTimestamp(orig.timestamp) } : {}) }
      : undefined;
  const next = {
    ...content,
    pageCount: pages + 1,
    ...(typeof content.originalPageCount === "number" ? { originalPageCount: pdfPages + 1 } : {}),
    ...(original && { cPages: { ...cPages, original } }),
  };
  const rows = cPages?.pages;
  if (!Array.isArray(rows)) {
    const ids = content.pages;
    if (Array.isArray(ids) && ids.length && ids.every((id) => typeof id === "string")) return growTablet(content, ids, pdfPages, next);
    if (snap.pages.length) throw invalid("unsupported page list: the document lists its pages outside cPages");
    return { content: next };
  }
  const shown = new Set((rows as { redir?: { value?: unknown } }[]).map((row) => row?.redir?.value));
  // rows that are all deleted would leave the reader with only the new page
  let ok = snap.pages.length > 0;
  for (let n = 1; n <= pdfPages; n++) ok &&= shown.has(n - 1);
  if (!ok) throw invalid("unsupported page list: the document's page list does not match its PDF");
  const top = (rows as Row[]).reduce((max, row) => {
    const idx = String(row.idx?.value ?? "");
    return idx > max ? idx : max;
  }, "");
  const pageId = randomUUID();
  const row = {
    id: pageId,
    idx: { timestamp: "1:2", value: nextIdx(top) },
    redir: { timestamp: "1:2", value: pdfPages },
    template: { timestamp: "1:1", value: "Blank" },
  };
  return { content: { ...next, cPages: { ...next.cPages, pages: [...rows, row] } }, pageId };
}

// The read-back .content agrees with a PDF of pdfPages pages: the page counts the tablet compares against, and the new page.
function consistent(content: Record<string, unknown>, pdfPages: number, pageId?: string): boolean {
  const cPages = content.cPages as { original?: Original | null; pages?: unknown } | undefined;
  const count = (v: unknown) => typeof v !== "number" || v === pdfPages;
  if (!count(content.originalPageCount) || !count(cPages?.original?.value)) return false;
  if (!pageId) return true;
  if (Array.isArray(cPages?.pages)) return (cPages.pages as { id?: unknown; redir?: Original }[]).some((r) => r?.id === pageId && r.redir?.value === pdfPages - 1);
  const { pages, redirectionPageMap: map } = content;
  const at = Array.isArray(pages) ? pages.indexOf(pageId) : -1;
  return at >= 0 && (!Array.isArray(map) || map[at] === pdfPages - 1);
}

// Reads the document back through the root: its line is still ours, the PDF has the new page and .content counts it.
async function verify(id: string, docHash: string, pdfName: string, pdfPages: number, pageId?: string) {
  // a failed read is tried twice, like the stroke tools
  for (let i = 0; i < 2; i++) {
    try {
      const entry = (await loadRoot()).entries.find((e) => e.id === id);
      if (entry?.hash !== docHash) return { ok: false, reason: "doc_changed" };
      const { files } = await documentFiles(entry);
      const pdf = files.find((f) => f.id === pdfName)!;
      const back = await load(await getBytes(pdf.hash, pdf.id));
      const contentFile = files.find((f) => f.id.endsWith(".content"))!;
      const content = JSON.parse((await getBytes(contentFile.hash, contentFile.id)).toString()) as Record<string, unknown>;
      return back.getPageCount() === pdfPages && consistent(content, pdfPages, pageId) ? { ok: true } : { ok: false, reason: "mismatch" };
    } catch {
      // retried once
    }
  }
  return { ok: false, reason: "error" };
}

// Appends one page to the end of an allowed PDF document and leaves every older page, ink file and page id alone.
// Same safety flow as writePage: backup, generation checked root swap, read back, restore on a failed check.
export async function appendPdfPage(input: AppendInput) {
  const { id, expectedPageCount } = input;
  assertAllowed(id, APPEND);
  const page = await newPage(input);
  const started = Date.now();
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(attempt * 50 + Math.random() * 50);
    const root0 = await loadRoot();
    const snap = await snapshotDocument(id, root0, APPEND);
    const log = (outcome: string, extra: Record<string, string | number | undefined> = {}) =>
      logWrite({ tool: "append_pdf_page", docId: id, oldRootHash: root0.hash, attempt, outcome, ...extra });
    const pdfFile = snap.files.find((f) => f.id.endsWith(".pdf"));
    if (!pdfFile) throw invalid("document has no PDF file");
    const pdf = await load(snap.bytes.get(pdfFile.id)!);
    const pdfPages = pdf.getPageCount();
    const before = snap.pages.length || pdfPages;
    if (before !== expectedPageCount) {
      log("page_count_changed");
      throw invalid(`page count changed; the document has ${before} pages now`);
    }
    const merged = await merge(pdf, page);
    if (merged.length > MAX_UPLOAD_BYTES) throw invalid("document is full; a new rolling document is needed");
    const grown = grow(snap, pdfPages, before);
    const metaFile = snap.files.find((f) => f.id.endsWith(".metadata"))!;
    const meta = JSON.parse(snap.bytes.get(metaFile.id)!.toString()) as Record<string, unknown>;
    const next = { ...meta, version: ((meta.version as number | undefined) ?? 0) + 1, lastModified: String(Date.now()) };
    const contentFile = snap.files.find((f) => f.id.endsWith(".content"))!;
    const changed = [
      [pdfFile.id, merged],
      [contentFile.id, Buffer.from(JSON.stringify(grown.content))],
      [metaFile.id, Buffer.from(JSON.stringify(next))],
    ] as const;
    const { backupId } = await saveBackup(snap);
    log("backed_up", { backupId });
    try {
      if (Date.now() - started > DEADLINE_MS) {
        log("deadline", { backupId });
        throw new RemarkableError("unavailable", 0, "deadline; nothing committed");
      }
      const uploaded = new Map<string, Awaited<ReturnType<typeof putBlob>>>();
      for (const [name, bytes] of changed) uploaded.set(name, await putBlob(name, bytes));
      const doc = await putDocument(id, snap.files.map((f) => uploaded.get(f.id) ?? f), snap.schema);
      const swapped = await swapRoot(id, root0, doc, (outcome) => log(outcome, { backupId }));
      if (!swapped) continue;
      log("committed", { backupId, newRootHash: swapped.newRootHash, generation: swapped.generation });
      const v = await verify(id, doc.hash, pdfFile.id, pdfPages + 1, grown.pageId);
      log(v.ok ? "verified" : "verify_failed", { backupId, reason: v.reason });
      const { restored, restoreVerified } = await restoreAfter(v, backupId, doc.hash, () => log("restore_failed", { backupId }), APPEND);
      return {
        id,
        pageCountBefore: before,
        pageCountAfter: before + 1,
        pageId: grown.pageId ?? null,
        pdfBytes: merged.length,
        backupId,
        attempts: attempt,
        verified: v.ok,
        reason: v.reason,
        restored,
        restoreVerified,
      };
    } catch (err) {
      throw withBackupId(err, backupId);
    }
  }
  logWrite({ tool: "append_pdf_page", docId: id, outcome: "gave_up" });
  throw new RemarkableError("unavailable", 412, "generation conflict; nothing committed after 3 attempts");
}
