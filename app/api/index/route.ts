import { randomUUID } from "node:crypto";
import { authorize } from "@/lib/auth";
import {
  type Sql,
  type VersionRef,
  type VersionState,
  acquireLease,
  countUnembedded,
  failVersion,
  getSql,
  hashRmBytes,
  loadVersions,
  putLayers,
  putVersion,
  releaseLease,
  renewLease,
  restrictVersion,
  retryBlobDeletes,
  schemaReady,
  setCurrent,
  setEmbedding,
  syncVisibility,
  unembeddedChunks,
} from "@/lib/page-index";
import { embedText, modelRejected, ocrPage } from "@/lib/page-index/models";
import { preparePage, withOcr } from "@/lib/page-index/prepare";
import {
  type Document,
  type FileEntry,
  composePng,
  findRmFile,
  RemarkableError,
  getFile,
  isTrashed,
  listLibrary,
  mapLimit,
  pageIdsFromContent,
  pdfAssetId,
  pdfPageText,
} from "@/lib/remarkable";
import { indexPageText, transcribe } from "@/lib/remarkable/pdf-ocr";
import { rasterizePdfPage } from "@/lib/remarkable/pdf-render";
import { RmError, parseRm } from "@/lib/rm";

export const maxDuration = 300;

// Stop starting new pages this long before maxDuration; one page (download,
// render, OCR, embeddings) must fit in it.
const DEADLINE_MARGIN_MS = 60_000;
// A page already started may run until this long before maxDuration.
const HARD_MARGIN_MS = 10_000;
const MODEL_TIMEOUT_MS = 45_000;
const EMBED_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 60_000;
const BLOB_RETRY_MS = 20_000;
const BLOB_RETRY_LIMIT = 20;
const BACKFILL_MS = 20_000;
const BACKFILL_LIMIT = 50;
const CONTENT_CONCURRENCY = 8;
// PDF pages attempted per pass. pdf.js is cleaned up after every page, but a scan page
// decodes to tens of MB and the function has little memory, so a pass ends cleanly
// (done false, documentsRemaining set) instead of running a 100-page scan to the OOM kill.
const MAX_PDF_PAGES_PER_PASS = 40;
const PDF_DOWNLOAD_TIMEOUT_MS = 60_000;
// Same cap as getFile for source PDFs.
const MAX_PDF_BYTES = 200 * 1024 * 1024;
// Bounds the page list of a PDF whose .content has pageCount but no page ids.
const MAX_PDF_PAGES = 5000;
// Same cap as getFile; larger pages are marked unsupported without a download.
const MAX_RM_BYTES = 50 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RM_HEADER = /^reMarkable \.lines file, version=(\d+)/;

type Stats = {
  processed: number;
  skipped: number;
  restricted: number;
  unsupported: number;
  failed: number;
  unembedded: number;
  documentsRemaining: number;
  done: boolean;
};

type Outcome = "processed" | "skipped" | "restricted" | "unsupported";

const outcomeOf = (known: VersionState): Outcome =>
  known.restricted ? "restricted" : known.unsupported ? "unsupported" : "skipped";

type PdfPage = {
  assetId: string;
  p: number;
  rm: FileEntry | undefined;
  // Names the inputs (PDF blob, page, .rm blob); stored as entry_hash so an unchanged
  // page is skipped without a download or render.
  key: string;
};
type PdfProxy = Awaited<ReturnType<typeof import("unpdf")["getDocumentProxy"]>>;

export async function POST(request: Request): Promise<Response> {
  const denied = authorize(request);
  if (denied) return denied;
  const deadline = Date.now() + maxDuration * 1000 - DEADLINE_MARGIN_MS;

  const sql = getSql();
  if (!sql) return Response.json({ error: "unconfigured" }, { status: 503 });
  if (!(await schemaReady(sql))) {
    return Response.json({ error: "schema_missing" }, { status: 503 });
  }
  const limit = await readLimit(request);
  if (limit === null) return Response.json({ error: "invalid_limit" }, { status: 400 });

  const holder = randomUUID();
  if (!(await acquireLease(sql, holder))) {
    return Response.json({ error: "busy" }, { status: 409 });
  }
  try {
    return Response.json(await indexPass(sql, limit, deadline, () => renewLease(sql, holder)));
  } catch (err) {
    if (err instanceof LeaseLost) return Response.json({ error: "busy" }, { status: 409 });
    throw err;
  } finally {
    await releaseLease(sql, holder);
  }
}

// No body or no limit: unlimited. Anything but a positive integer: null.
async function readLimit(request: Request): Promise<number | null> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Infinity;
  }
  const limit = (body as { limit?: unknown } | null)?.limit;
  if (limit === undefined) return Infinity;
  return Number.isInteger(limit) && (limit as number) >= 1 ? (limit as number) : null;
}

function timeout(deadline: number, ms: number): AbortSignal {
  return AbortSignal.timeout(Math.max(1, Math.min(deadline - Date.now(), ms)));
}

// getFile and listLibrary take no signal, so a hung call is abandoned rather than aborted.
async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timeout`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function download(entry: FileEntry): Promise<Uint8Array> {
  return withTimeout(getFile(entry), DOWNLOAD_TIMEOUT_MS, "download");
}

async function readContent(doc: Document): Promise<Record<string, unknown> | null> {
  const entry = doc.files.find((file) => file.id.endsWith(".content"));
  if (!entry) return null;
  try {
    const content: unknown = JSON.parse(new TextDecoder().decode(await download(entry)));
    return content && typeof content === "object" ? (content as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

class LeaseLost extends Error {}

// A page step that failed for a reason that is not the page's fault. Not counted toward
// unsupported: model rejections were already counted by failVersion; model errors (auth,
// quota, rate limit, 5xx, timeouts), storage errors (Blob, Postgres) and render errors
// (canvas or resvg failing to load or run, out of memory) say nothing about the page.
// Render errors stay uncounted because the environment cannot be told from the page; a
// page whose bytes are really unusable already ends unsupported through RmError.
class PageFailure extends Error {
  constructor(readonly reason: "model_rejected" | "model_error" | "storage" | "render", readonly cause: unknown) {
    super(reason);
    this.name = "PageFailure";
  }
}

async function guard<T>(reason: "storage" | "render", step: Promise<T>): Promise<T> {
  try {
    return await step;
  } catch (err) {
    // A Postgres data error (SQLSTATE 22xxx) comes from the page's own content: keep it counted.
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && code.startsWith("22")) throw err;
    throw new PageFailure(reason, err);
  }
}

// A PDF that could not be downloaded or opened (not a corrupt or protected PDF): the same
// for every page, so the document is abandoned for this pass instead of failing each page.
class OpenFailure extends Error {
  constructor(readonly cause: unknown) {
    super("open_failed");
  }
}

const errorName = (err: unknown) => (err instanceof Error ? err.name : "unknown");

// Logs why a page failed (ids and error names only, never page text or messages) and counts
// the attempt against its version, so after MAX_FAILURES the page is unsupported and later
// passes skip it. Not counted: PageFailure reasons, and cloud or download failures (an outage
// hits every page of the pass; counting would mark healthy pages unsupported for good).
async function failedPage(sql: Sql, ref: VersionRef, err: unknown): Promise<void> {
  if (err instanceof LeaseLost) throw err;
  const cause = err instanceof PageFailure ? err.cause : err;
  let reason = "error";
  if (err instanceof PageFailure) reason = err.reason;
  else if (err instanceof RemarkableError) reason = "cloud";
  else if (err instanceof Error && ["download timeout", "truncated download"].includes(err.message)) reason = "download";
  console.warn(
    JSON.stringify({
      event: "index_page_failed",
      reason,
      error: errorName(cause),
      assetId: ref.assetId,
      entryHash: ref.entryHash,
    }),
  );
  if (reason === "error") await failVersion(sql, ref, false);
}

async function indexPass(
  sql: Sql,
  limit: number,
  deadline: number,
  renew: () => Promise<boolean>,
): Promise<Stats> {
  // Throws when this pass no longer holds the lease (expired, taken by another pass).
  const keepLease = async () => {
    if (!(await renew())) throw new LeaseLost("lease lost");
  };
  const stats: Stats = {
    processed: 0,
    skipped: 0,
    restricted: 0,
    unsupported: 0,
    failed: 0,
    unembedded: 0,
    documentsRemaining: 0,
    done: false,
  };
  await retryBlobDeletes(sql, BLOB_RETRY_LIMIT, timeout(deadline, BLOB_RETRY_MS));
  await backfillEmbeddings(sql, deadline);

  const library = await withTimeout(listLibrary(), LIST_TIMEOUT_MS, "list");
  await keepLease();
  const byId = new Map(library.documents.map((doc) => [doc.id, doc]));
  const notebooks = library.documents.filter(
    (doc) => doc.fileType === "notebook" && !isTrashed(doc, byId),
  );
  const versions = await loadVersions(sql);
  // Notebooks first, then PDFs; EPUBs have no page text to index.
  const pdfs = library.documents.filter((doc) => doc.fileType === "pdf" && !isTrashed(doc, byId));
  const contents = await mapLimit([...notebooks, ...pdfs], CONTENT_CONCURRENCY, readContent);
  await keepLease();

  let clean = library.complete;
  let attempts = 0;
  let pdfAttempts = 0;
  const seen: string[] = [];
  const current: [string, string][] = [];
  const openFailed = (docId: string, err: unknown) => {
    console.warn(JSON.stringify({ event: "index_pdf_failed", docId, error: errorName(err) }));
    stats.failed++;
    clean = false;
  };
  const finish = async (hideUnseen: boolean) => {
    await setCurrent(sql, current);
    await syncVisibility(sql, seen, hideUnseen);
    stats.unembedded = await countUnembedded(sql);
    return stats;
  };

  for (let i = 0; i < notebooks.length; i++) {
    const doc = notebooks[i];
    const content = contents[i];
    if (!content) {
      clean = false;
      continue;
    }
    for (const { id: pageId } of pageIdsFromContent(content, doc.files)) {
      // pageId becomes part of asset ids and blob keys.
      if (!UUID.test(pageId)) continue;
      const rmFile = findRmFile(doc.files, pageId);
      if (!rmFile) continue;
      const assetId = `${doc.id}/${pageId}`;

      // Known versions cost no download, so they never count against the deadline.
      const known = versions.get(`${assetId}:${rmFile.hash}`);
      if (known && (known.restricted || known.unsupported || known.hasOcr)) {
        stats[outcomeOf(known)]++;
        seen.push(assetId);
        current.push([assetId, known.id]);
        continue;
      }

      if (Date.now() >= deadline || attempts >= limit) {
        stats.documentsRemaining = notebooks.length - i + pdfs.length;
        return finish(false);
      }
      attempts++;
      seen.push(assetId);
      await keepLease();
      try {
        stats[await indexPage(sql, versions, doc.id, assetId, rmFile, deadline, keepLease)]++;
      } catch (err) {
        stats.failed++;
        clean = false;
        await failedPage(sql, { assetId, notebookId: doc.id, sha256: rmFile.hash, entryHash: rmFile.hash }, err);
      }
    }
  }

  for (let j = 0; j < pdfs.length; j++) {
    const doc = pdfs[j];
    const content = contents[notebooks.length + j];
    if (!content) {
      clean = false;
      continue;
    }
    const pdfFile = doc.files.find((file) => file.id.endsWith(".pdf"))!;
    const ids = pageIdsFromContent(content, doc.files);
    const oversize = pdfFile.size > MAX_PDF_BYTES;
    let opened: Promise<PdfProxy> | undefined;
    const open = () => (opened ??= openPdf(pdfFile));
    try {
      // Without page ids (never opened on the device) the PDF itself says how many pages it has.
      // The device's pageCount is used when positive; only a count of 0 or none needs a download.
      let count = 0;
      if (!ids.length && !oversize) {
        const declared = content.pageCount;
        if (typeof declared === "number" && declared > 0) count = Math.min(Math.floor(declared), MAX_PDF_PAGES);
        else if (Date.now() >= deadline) {
          stats.documentsRemaining = pdfs.length - j;
          return finish(false);
        } else try {
          count = Math.min((await open()).numPages, MAX_PDF_PAGES);
        } catch (err) {
          if (!unreadablePdf(err)) openFailed(doc.id, err);
        }
      }
      const pages = pdfPages(doc, ids, pdfFile, count);
      // A failed source download or render must not hide the document's pages.
      seen.push(...pages.map((page) => page.assetId));
      if (oversize) {
        console.warn(JSON.stringify({ event: "index_pdf_skipped", reason: "oversize", docId: doc.id, size: pdfFile.size }));
        continue;
      }
      for (const page of pages) {
        const known = versions.get(`${page.assetId}:${page.key}`);
        if (known && (known.restricted || known.unsupported || known.hasText)) {
          stats[outcomeOf(known)]++;
          current.push([page.assetId, known.id]);
          continue;
        }
        if (Date.now() >= deadline || attempts >= limit || pdfAttempts >= MAX_PDF_PAGES_PER_PASS) {
          stats.documentsRemaining = pdfs.length - j;
          return finish(false);
        }
        attempts++;
        pdfAttempts++;
        await keepLease();
        try {
          stats[await indexPdfPage(sql, versions, open, doc.id, page, deadline, keepLease)]++;
        } catch (err) {
          if (err instanceof OpenFailure) {
            // Not a page attempt: a bad PDF must not use up the limit or the page cap.
            attempts--;
            pdfAttempts--;
            openFailed(doc.id, err.cause);
            break;
          }
          stats.failed++;
          clean = false;
          await failedPage(sql, { assetId: page.assetId, notebookId: doc.id, sha256: page.key, entryHash: page.key }, err);
        }
      }
    } finally {
      await opened?.then((pdf) => pdf.loadingTask.destroy(), () => {});
    }
  }

  stats.done = true;
  await keepLease();
  return finish(clean);
}

// Image-and-ink pages of a PDF: the cPages ids that map to a PDF page, or pages 1..count
// when the document was never opened on the device (no ids).
function pdfPages(
  doc: Document,
  ids: ReturnType<typeof pageIdsFromContent>,
  pdfFile: FileEntry,
  count: number,
): PdfPage[] {
  const refs = ids.length
    ? ids.map(({ id, pdfPage }) => ({ pageId: id as string | undefined, p: pdfPage }))
    : Array.from({ length: count }, (_, i) => ({ pageId: undefined, p: i + 1 }));
  return refs.flatMap(({ pageId, p }) => {
    const assetId = p ? pdfAssetId(doc.id, pageId, p) : null;
    if (!p || !assetId) return [];
    const rm = pageId ? findRmFile(doc.files, pageId) : undefined;
    return [{ assetId, p, rm, key: `pdf:${pdfFile.hash}:${p}:${rm?.hash ?? ""}` }];
  });
}

async function openPdf(file: FileEntry): Promise<PdfProxy> {
  const { getDocumentProxy } = await import("unpdf");
  const bytes = await withTimeout(getFile(file), PDF_DOWNLOAD_TIMEOUT_MS, "download");
  // A short body would look like a corrupt PDF; it is a transient download failure.
  if (Number.isFinite(file.size) && bytes.length !== file.size) throw new Error("truncated download");
  return getDocumentProxy(bytes);
}

// The PDF bytes arrived but cannot be opened; fails the same way every time (a download
// timeout or 5xx has a different error and is retried).
const unreadablePdf = (err: unknown) =>
  err instanceof Error && ["InvalidPDFException", "PasswordException"].includes(err.name);

// One PDF page. Pages with a PDF text layer are stored as native text keyed by the input
// key, with no render and no PNG. Image-only pages are rendered (PDF background plus ink,
// the PNG read_document OCRs); that version is keyed by the PNG's SHA-256.
async function indexPdfPage(
  sql: Sql,
  versions: Map<string, VersionState>,
  open: () => Promise<PdfProxy>,
  notebookId: string,
  { assetId, p, rm, key }: PdfPage,
  deadline: number,
  keepLease: () => Promise<void>,
): Promise<Outcome> {
  const marked = (outcome: "restricted" | "unsupported", reason: string) => {
    console.warn(JSON.stringify({ event: "index_page_marked", outcome, reason, assetId, entryHash: key }));
    return outcome;
  };
  const unsupported = async (reason: string) => {
    await failVersion(sql, { assetId, notebookId, sha256: key, entryHash: key }, true);
    return marked("unsupported", reason);
  };
  if (p < 1) return unsupported("page_out_of_range");
  let pdf: PdfProxy;
  try {
    pdf = await open();
  } catch (err) {
    if (!unreadablePdf(err)) throw new OpenFailure(err);
    return unsupported("pdf_unreadable");
  }
  if (p > pdf.numPages) return unsupported("page_out_of_range");

  try {
    const hardLimit = deadline + DEADLINE_MARGIN_MS - HARD_MARGIN_MS;
    const native = await pdfPageText(pdf, p);
    if (native.trim()) {
      const stored = await guard("storage", indexPageText(sql, { assetId, notebookId, sha256: key, entryHash: key }, null, { provenance: "native", text: native }, timeout(hardLimit, EMBED_TIMEOUT_MS)));
      return stored ? "processed" : marked("restricted", "credentials");
    }

    let strokes;
    if (rm && rm.size > MAX_RM_BYTES) return unsupported("rm_oversize");
    try {
      strokes = rm ? parseRm(await download(rm)).strokes : [];
    } catch (err) {
      if (!(err instanceof RmError)) throw err;
      return unsupported("rm_error");
    }
    const png = await guard("render", rasterizePdfPage(pdf, p).then((background) => composePng(strokes, background)));
    const ref: VersionRef = { assetId, notebookId, sha256: hashRmBytes(png), entryHash: key };
    const known = versions.get(`${assetId}:${ref.sha256}`);
    if (known && (known.restricted || known.unsupported || known.hasText)) {
      await guard("storage", putVersion(sql, ref, null));
      return outcomeOf(known);
    }

    await keepLease();
    let text;
    try {
      text = await transcribe(png, timeout(hardLimit, MODEL_TIMEOUT_MS));
    } catch (err) {
      if (!modelRejected(err)) throw new PageFailure("model_error", err);
      if (await failVersion(sql, ref, false)) return marked("unsupported", "model_rejected");
      throw new PageFailure("model_rejected", err);
    }
    const stored = await guard("storage", indexPageText(sql, ref, png, { provenance: "ocr", text }, timeout(hardLimit, EMBED_TIMEOUT_MS)));
    return stored ? "processed" : marked("restricted", "credentials");
  } finally {
    // Frees the page's decoded images and text content (pdf.js keeps them until cleanup).
    // A failing cleanup must not replace the page's real error.
    await pdf.getPage(p).then((page) => page.cleanup(), () => {});
  }
}

// Retries chunks whose embedding failed in an earlier pass, in its own time budget.
async function backfillEmbeddings(sql: Sql, deadline: number): Promise<void> {
  const signal = timeout(deadline, BACKFILL_MS);
  for (const chunk of await unembeddedChunks(sql, BACKFILL_LIMIT)) {
    if (signal.aborted) return;
    const embedding = await embedText(chunk.text, signal);
    if (embedding) await setEmbedding(sql, chunk.id, embedding);
  }
}

async function indexPage(
  sql: Sql,
  versions: Map<string, VersionState>,
  notebookId: string,
  assetId: string,
  rmFile: FileEntry,
  deadline: number,
  keepLease: () => Promise<void>,
): Promise<Outcome> {
  // One log line per page marked, so prod shows why: ids, hashes, sizes and codes only.
  const marked = (outcome: "restricted" | "unsupported", reason: string, extra: object = {}) => {
    console.warn(
      JSON.stringify({ event: "index_page_marked", outcome, reason, assetId, entryHash: rmFile.hash, size: rmFile.size, ...extra }),
    );
    return outcome;
  };
  if (rmFile.size > MAX_RM_BYTES) {
    const ref = { assetId, notebookId, sha256: rmFile.hash, entryHash: rmFile.hash };
    await failVersion(sql, ref, true);
    return marked("unsupported", "oversize");
  }
  const rmBytes = await download(rmFile);
  const ref: VersionRef = {
    assetId,
    notebookId,
    sha256: hashRmBytes(rmBytes),
    entryHash: rmFile.hash,
  };

  // Entry hash and bytes disagree but the bytes are known: record the entry
  // hash as an alias so the next pass skips the download.
  const known = versions.get(`${assetId}:${ref.sha256}`);
  const ids = { sha256: ref.sha256, bytes: rmBytes.length };
  if (known?.restricted) {
    await restrictVersion(sql, ref);
    return marked("restricted", "known_restricted", ids);
  }
  if (known?.unsupported) {
    await failVersion(sql, ref, true);
    return marked("unsupported", "known_unsupported", ids);
  }
  if (known?.hasOcr) {
    await guard("storage", putVersion(sql, ref, null));
    return "skipped";
  }

  let page;
  try {
    page = await preparePage(rmBytes);
  } catch (err) {
    // Unparseable (e.g. .rm version not 3, 5 or 6) or too large to render: fails the same way every time.
    if (!(err instanceof RmError)) throw new PageFailure("render", err);
    await failVersion(sql, ref, true);
    // Header version only, never page content: tells unknown versions from parser gaps.
    const header = RM_HEADER.exec(new TextDecoder().decode(rmBytes.subarray(0, 43)));
    return marked("unsupported", "rm_error", {
      ...ids,
      error: err.message,
      rmVersion: header ? Number(header[1]) : null,
    });
  }
  if (!page) {
    await restrictVersion(sql, ref);
    return marked("restricted", "credentials", ids);
  }

  // Started before the soft deadline, so the page may use time up to the hard limit.
  const hardLimit = deadline + DEADLINE_MARGIN_MS - HARD_MARGIN_MS;
  await keepLease();
  let ocr;
  try {
    ocr = await ocrPage(page.pngBytes, timeout(hardLimit, MODEL_TIMEOUT_MS));
  } catch (err) {
    if (!modelRejected(err)) throw new PageFailure("model_error", err);
    if (await failVersion(sql, ref, false)) return marked("unsupported", "model_rejected", ids);
    throw new PageFailure("model_rejected", err);
  }
  const layers = withOcr(page.layers, ocr);
  if (!layers) {
    await restrictVersion(sql, ref);
    return marked("restricted", "ocr_credentials", ids);
  }

  // Embeddings are computed before any transaction opens, with their own budget.
  const signal = timeout(hardLimit, EMBED_TIMEOUT_MS);
  const embedded = await Promise.all(
    layers.map(async (layer) => ({
      ...layer,
      embedding: layer.text.trim() ? await embedText(layer.text, signal) : null,
    })),
  );
  await guard("storage", putVersion(sql, ref, page.pngBytes).then((versionId) => putLayers(sql, versionId, embedded)));
  return "processed";
}
