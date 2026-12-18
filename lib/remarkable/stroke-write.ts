import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { RemarkableError, findRmFile } from ".";
import { RmError, parseRm, penStyle, strokesToSvg, type RmPage } from "../rm";
import { checkText, layoutText } from "../rm/font";
import { nonWhitePixels } from "../rm/png";
import { encodeLayerAppend, encodeLinesAppend, scanV6, type Pt, type Scan } from "../rm/write";
import { assertAllowed, logWrite, restoreDocument, saveBackup, snapshotDocument, type Kind, type Snapshot } from "./backup";
import { documentFiles, getBytes, loadRoot, putBlob, putDocument, putRoot, rootHead, rootIndex, sha256, sleep, type RootEntry } from "./write";

export const MAX_ATTEMPTS = 3;
// No commit after this long, so verify and restore always fit in maxDuration.
export const DEADLINE_MS = 150_000;
// A page past this many strokes is too heavy to sync (a 44,000 stroke page failed); a typed
// line is a few hundred strokes, so 5000 leaves room for dense handwriting.
export const MAX_PAGE_STROKES = 5000;
export const MARGIN = 72;
export const CLEARANCE = 24;
export const PAD = 4;
export const ROW_STEP = 8;
export const PAGE_W = 1404;
export const PAGE_H = 1872;

export type Region = { x: number; y: number; width: number; height: number };
export type Bbox = { x: number; y: number; width: number; height: number };

export function invalid(message: string): RemarkableError {
  return new RemarkableError("invalid_input", 0, message);
}

export type Rect = { x0: number; y0: number; x1: number; y1: number };

export function obstacles(strokes: RmPage["strokes"]): Rect[] {
  const rects: Rect[] = [];
  for (const stroke of strokes) {
    const pts = stroke.points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
    if (!pts.length) continue;
    const pad = penStyle({ ...stroke, points: pts })!.width / 2 + CLEARANCE;
    rects.push({
      x0: Math.min(...pts.map((p) => p.x)) - pad,
      y0: Math.min(...pts.map((p) => p.y)) - pad,
      x1: Math.max(...pts.map((p) => p.x)) + pad,
      y1: Math.max(...pts.map((p) => p.y)) + pad,
    });
  }
  return rects;
}

// Leftmost x in [lo, hi] where a block of width bw fits between the rects, or null.
function gapIn(rects: Rect[], lo: number, hi: number, bw: number): number | null {
  let cursor = lo;
  for (const r of [...rects].sort((a, b) => a.x0 - b.x0)) {
    if (r.x0 - cursor >= bw) return cursor;
    cursor = Math.max(cursor, r.x1);
  }
  return hi - cursor >= bw ? cursor : null;
}

// Page units: x centred on 0, y down from the top. Never over existing ink.
export function placeText(
  text: string,
  parsed: RmPage,
  paper: Scan["paper"],
  region?: Region,
): { strokes: Pt[][]; bbox: Bbox } {
  const W = Math.min(paper?.w ?? PAGE_W, PAGE_W);
  const H = Math.min(paper?.h ?? PAGE_H, PAGE_H);
  if (parsed.text.trim() && !region) throw invalid("page has typed text; pass region");
  const rects = obstacles(parsed.strokes);
  let at: { x: number; y: number };
  if (region) {
    if (region.x < -W / 2 || region.x + region.width > W / 2 || region.y < 0 || region.y + region.height > H) {
      throw invalid("region is outside the page");
    }
    const laid = layoutText(text, region.width);
    if (laid.height > region.height) throw invalid("text does not fit the region");
    const hit = rects.some(
      (r) =>
        region.x - PAD < r.x1 &&
        region.x + laid.width + PAD > r.x0 &&
        region.y - PAD < r.y1 &&
        region.y + laid.height + PAD > r.y0,
    );
    if (hit) throw invalid("region overlaps existing ink");
    at = region;
    return finish(laid.strokes, at);
  }
  const laid = layoutText(text, W - 2 * MARGIN);
  const lo = -W / 2 + MARGIN;
  const below = Math.max(MARGIN, ...rects.map((r) => r.y1));
  if (below + laid.height <= H - MARGIN) return finish(laid.strokes, { x: lo, y: below });
  for (let y = MARGIN; y + laid.height <= H - MARGIN; y += ROW_STEP) {
    const row = rects.filter((r) => r.y0 < y + laid.height && r.y1 > y);
    const x = gapIn(row, lo, W / 2 - MARGIN, laid.width);
    if (x !== null) return finish(laid.strokes, { x, y });
  }
  throw invalid("no empty space on page; pass region");
}

function finish(strokes: Pt[][], at: { x: number; y: number }): { strokes: Pt[][]; bbox: Bbox } {
  const moved = strokes.map((s) => s.map((p) => ({ x: p.x + at.x, y: p.y + at.y })));
  const all = moved.flat();
  const x0 = Math.min(...all.map((p) => p.x)) - PAD;
  const y0 = Math.min(...all.map((p) => p.y)) - PAD;
  const x1 = Math.max(...all.map((p) => p.x)) + PAD;
  const y1 = Math.max(...all.map((p) => p.y)) + PAD;
  return { strokes: moved, bbox: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } };
}

const authorShape = z.looseObject({
  cPages: z.looseObject({
    uuids: z.array(z.looseObject({ first: z.string(), second: z.number().optional() })).min(1),
  }),
});

// The tablet's own author: first cPages.uuids entry, registered in the page's author block.
// Otherwise the author of the page's highest line item id: PR 210 allocate_ids restricted to
// line item ids, plus a registered-author check (>= 1, and registered when an author block exists).
export function authorFor(scan: Scan, content: Record<string, unknown>): { author: number; source: "content" | "lines" } {
  const parsed = authorShape.safeParse(content);
  if (parsed.success) {
    const { first, second } = parsed.data.cPages.uuids[0];
    for (const [index, uuid] of scan.authors) {
      if (uuid === first.toLowerCase() && index >= 1 && (second === undefined || second === index)) {
        return { author: index, source: "content" };
      }
    }
  }
  const line = scan.maxLineId?.[0];
  if (line !== undefined && line >= 1 && (!scan.hasAuthorBlock || scan.authors.has(line))) {
    return { author: line, source: "lines" };
  }
  const contentAuthors = parsed.success ? parsed.data.cPages.uuids.length : 0;
  throw invalid(
    `page author not registered (authorBlock: ${scan.hasAuthorBlock ? "yes" : "no"}, authors: ${scan.authors.size}, contentAuthors: ${contentAuthors}, lineAuthor: ${line ?? "none"})`,
  );
}

export type WriteInput = {
  id: string;
  page: number;
  text: string;
  expectedPageHash?: string;
  region?: Region;
  layer?: "existing" | "new";
};

type Built = {
  orig: Buffer;
  next: Buffer;
  parsed: RmPage;
  added: number;
  bbox: Bbox;
  nonWhiteBefore: number;
  layer: "existing" | "new";
  authorSource: "content" | "lines";
};

async function build(snap: Snapshot, rmId: string, text: string, input: WriteInput): Promise<Built> {
  try {
    const orig = snap.bytes.get(rmId)!;
    const scan = scanV6(orig);
    const { author, source: authorSource } = authorFor(scan, snap.content);
    const parsed = parseRm(orig);
    const place = placeText(text, parsed, scan.paper, input.region);
    const total = parsed.strokes.length + place.strokes.length;
    if (total > MAX_PAGE_STROKES) {
      throw invalid(`page would have ${total} strokes, over the ${MAX_PAGE_STROKES} stroke limit; nothing written`);
    }
    const nonWhiteBefore = await nonWhitePixels(strokesToSvg(parsed.strokes));
    const layer = input.layer ?? "existing";
    let tail: Buffer;
    if (layer === "new") tail = encodeLayerAppend(author, scan.maxCounter + 1, place.strokes);
    else {
      if (!scan.lastLineParent) throw invalid("page has no ink layer; use layer new");
      tail = encodeLinesAppend(scan.lastLineParent, author, scan.maxCounter + 1, place.strokes);
    }
    const next = Buffer.concat([orig, tail]);
    if (parseRm(next).strokes.length !== parsed.strokes.length + place.strokes.length) {
      throw new RemarkableError("unavailable", 0, "encode self-check failed");
    }
    scanV6(next);
    return { orig, next, parsed, added: place.strokes.length, bbox: place.bbox, nonWhiteBefore, layer, authorSource };
  } catch (err) {
    if (err instanceof RemarkableError) throw err;
    if (err instanceof RmError) throw invalid("unsupported page");
    throw new RemarkableError("unavailable", 0, "render failed");
  }
}

type Verified = { ok: boolean; reason?: string; prefixIdentical: boolean; nonWhiteAfter: number | null };

// What every page write builds: the page bytes before and after, and the render before.
type Base = { orig: Buffer; next: Buffer; nonWhiteBefore: number };

// One read of the page through the live chain; null when the document line moved.
async function readBack(id: string, pageId: string, docHash: string): Promise<Buffer | null> {
  const entry = (await loadRoot()).entries.find((e) => e.id === id);
  if (entry?.hash !== docHash) return null;
  const rm = findRmFile((await documentFiles(entry)).files, pageId)!;
  return getBytes(rm.hash, rm.id);
}

// Reads the page back and compares it with what was written. ok comes from the bytes alone;
// a failed read is tried twice, a failed render (svg is lazy, so it runs in the informational
// try) only drops nonWhiteAfter. check throws on a page that does not parse.
async function verify<B extends Base>(
  id: string,
  pageId: string,
  docHash: string,
  b: B,
  newPageHash: string,
  check: (back: Buffer, b: B) => { ok: boolean; svg: () => string },
): Promise<Verified> {
  const fail = (reason: string, prefixIdentical = false): Verified => ({ ok: false, reason, prefixIdentical, nonWhiteAfter: null });
  let back: Buffer | null | undefined;
  for (let i = 0; i < 2 && back === undefined; i++) {
    try {
      back = await readBack(id, pageId, docHash);
    } catch {
      // retried once
    }
  }
  if (back === undefined) return fail("error");
  if (back === null) return fail("doc_changed");
  const prefixIdentical = back.subarray(0, b.orig.length).equals(b.orig);
  let checked: { ok: boolean; svg: () => string };
  try {
    checked = check(back, b);
  } catch {
    return fail("error", prefixIdentical);
  }
  if (!(prefixIdentical && sha256(back) === newPageHash && checked.ok)) return fail("mismatch", prefixIdentical);
  let nonWhiteAfter: number | null = null;
  try {
    nonWhiteAfter = await nonWhitePixels(checked.svg());
  } catch {
    // informational only
  }
  return { ok: true, prefixIdentical, nonWhiteAfter };
}

// Puts a root that gives document id the line doc, if the root is still root0 (a page change moves
// the root hash). null when the root moved or on a 412: the caller starts over.
export async function swapRoot(
  id: string,
  root0: Snapshot["root"],
  doc: RootEntry,
  log: (outcome: string) => void,
): Promise<{ newRootHash: string; generation: number } | null> {
  const { hash: newRootHash } = await putBlob("root.docSchema", rootIndex(root0.entries.map((e) => (e.id === id ? doc : e))));
  if ((await rootHead()).hash !== root0.hash) {
    log("root_changed");
    return null;
  }
  let generation: number | null;
  try {
    generation = await putRoot(newRootHash, root0.generation);
  } catch (err) {
    // a lost acknowledgement: only our write can give this document our docSchema hash
    let landed: number | null = null;
    try {
      const now = await loadRoot();
      if (now.entries.find((e) => e.id === id)?.hash === doc.hash) landed = now.generation;
    } catch {
      // the check failed too; the original error is what is reported
    }
    if (landed === null) {
      log("error");
      throw err;
    }
    generation = landed;
  }
  if (generation === null) {
    log("conflict_412");
    return null;
  }
  return { newRootHash, generation };
}

// After a failed verify, puts the backed-up line back unless someone else changed the document.
export async function restoreAfter(
  v: { ok: boolean; reason?: string },
  backupId: string,
  docHash: string,
  failed: () => void,
  kind?: Kind,
): Promise<{ restored: boolean; restoreVerified: boolean | null }> {
  if (v.ok || v.reason === "doc_changed") return { restored: false, restoreVerified: null };
  try {
    const r = await restoreDocument(backupId, { expectDocHash: docHash }, undefined, kind);
    return { restored: r.restored, restoreVerified: r.restored ? r.verified !== false : false };
  } catch {
    failed();
    return { restored: false, restoreVerified: null };
  }
}

// Every failure after the backup names it, so the caller has an undo handle.
export function withBackupId(err: unknown, backupId: string): RemarkableError {
  const suffix = `; backupId ${backupId}`;
  if (err instanceof RemarkableError) return new RemarkableError(err.code, err.status, err.message + suffix);
  return new RemarkableError("unavailable", 0, "unexpected error" + suffix);
}

// The safety flow shared by the page write tools. build is pure (a refusal writes no backup);
// check compares the page read back with what build made; result adds the tool's own fields.
export async function writePage<B extends Base, R extends Record<string, unknown>>(
  tool: "write_page_strokes" | "write_page_text",
  input: { id: string; page: number; expectedPageHash?: string },
  build: (snap: Snapshot, rmId: string) => Promise<B>,
  check: (back: Buffer, b: B) => { ok: boolean; svg: () => string },
  result: (b: B) => R,
) {
  assertAllowed(input.id);
  const { id, page } = input;
  const started = Date.now();
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(attempt * 50 + Math.random() * 50);
    const root0 = await loadRoot();
    const snap = await snapshotDocument(id, root0);
    const ref = snap.pages[page - 1];
    if (!ref) throw invalid("invalid page");
    if (!ref.rm) throw invalid("page has no ink file");
    const oldPageHash = sha256(snap.bytes.get(ref.rm.id)!);
    const log = (outcome: string, extra: Record<string, string | number | undefined> = {}) =>
      logWrite({ tool, docId: id, pageId: ref.pageId, oldPageHash, oldRootHash: root0.hash, attempt, outcome, ...extra });
    if (input.expectedPageHash && input.expectedPageHash !== oldPageHash) {
      log("page_changed");
      throw invalid("page changed");
    }
    // pure, so a refusal writes no backup
    const built = await build(snap, ref.rm.id);
    const { backupId } = await saveBackup(snap);
    log("backed_up", { backupId });
    try {
      if (Date.now() - started > DEADLINE_MS) {
        log("deadline", { backupId });
        throw new RemarkableError("unavailable", 0, "deadline; nothing committed");
      }
      const newPageHash = sha256(built.next);
      const rmEntry = await putBlob(ref.rm.id, built.next);
      const doc = await putDocument(id, snap.files.map((f) => (f.id === ref.rm!.id ? rmEntry : f)), snap.schema);
      const swapped = await swapRoot(id, root0, doc, (outcome) => log(outcome, { backupId }));
      if (!swapped) continue;
      const { newRootHash, generation } = swapped;
      log("committed", { backupId, newPageHash, newRootHash, generation });
      const v = await verify(id, ref.pageId, doc.hash, built, newPageHash, check);
      log(v.ok ? "verified" : "verify_failed", { backupId, reason: v.reason, newPageHash, generation });
      const { restored, restoreVerified } = await restoreAfter(v, backupId, doc.hash, () => log("restore_failed", { backupId }));
      return {
        backupId,
        pageId: ref.pageId,
        attempts: attempt,
        ...result(built),
        prefixIdentical: v.prefixIdentical,
        oldPageHash,
        newPageHash,
        oldRootHash: root0.hash,
        newRootHash,
        generation,
        nonWhiteBefore: built.nonWhiteBefore,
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
  logWrite({ tool, docId: id, outcome: "gave_up" });
  throw new RemarkableError("unavailable", 412, "generation conflict; nothing committed after 3 attempts");
}

function checkStrokes(back: Buffer, b: Built): { ok: boolean; svg: () => string } {
  const strokes = parseRm(back).strokes;
  const n = b.parsed.strokes.length;
  return {
    ok: strokes.length === n + b.added && isDeepStrictEqual(strokes.slice(0, n), b.parsed.strokes),
    svg: () => strokesToSvg(strokes),
  };
}

export async function writePageStrokes(input: WriteInput) {
  assertAllowed(input.id);
  const text = checkText(input.text);
  return writePage(
    "write_page_strokes",
    input,
    (snap, rmId) => build(snap, rmId, text, input),
    checkStrokes,
    (b) => ({
      originalStrokes: b.parsed.strokes.length,
      newStrokes: b.added,
      totalStrokes: b.parsed.strokes.length + b.added,
      layer: b.layer,
      authorSource: b.authorSource,
      bbox: b.bbox,
    }),
  );
}
