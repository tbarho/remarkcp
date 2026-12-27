import { createHash } from "node:crypto";
import { PDFDocument, StandardFonts } from "pdf-lib";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Document } from "@/lib/remarkable";
import { fakeCloud } from "./fake-cloud";
import { writeLine, writeRm } from "./rm-write";
import { isLocalDatabase } from "./local-db-guard";

// Writes and truncates page_* tables: never run against a hosted database.
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const hasDatabase = isLocalDatabase(DATABASE_URL);

vi.mock("@/lib/page-index/models", async () => {
  const actual = await vi.importActual<typeof import("@/lib/page-index/models")>("@/lib/page-index/models");
  return {
    ...actual,
    ocrPage: vi.fn(async () => ({ ocr: "notebook words" })),
    transcribePage: vi.fn(),
    embedText: vi.fn(async () => null),
  };
});
vi.mock("@/lib/remarkable", async () => {
  const actual = await vi.importActual<typeof import("@/lib/remarkable")>("@/lib/remarkable");
  return { ...actual, listLibrary: vi.fn(actual.listLibrary) };
});

vi.mock("@/lib/remarkable/pdf-render", async () => {
  const actual = await vi.importActual<typeof import("@/lib/remarkable/pdf-render")>("@/lib/remarkable/pdf-render");
  return { ...actual, rasterizePdfPage: vi.fn(actual.rasterizePdfPage) };
});

// Records the pdf.js pages and loading tasks the route touches, with unchanged behaviour.
const pdfjs = vi.hoisted(() => ({ cleaned: [] as number[], destroyed: 0, onGetPage: null as null | ((n: number) => void), nul: false }));
vi.mock("unpdf", async () => {
  const actual = await vi.importActual<typeof import("unpdf")>("unpdf");
  return {
    ...actual,
    getDocumentProxy: vi.fn(async (...args: Parameters<typeof actual.getDocumentProxy>) => {
      const doc = await actual.getDocumentProxy(...args);
      const getPage = doc.getPage.bind(doc);
      const seen = new WeakSet<object>();
      doc.getPage = async (n: number) => {
        pdfjs.onGetPage?.(n);
        const page = await getPage(n);
        if (!seen.has(page)) {
          seen.add(page);
          if (pdfjs.nul) {
            const getTextContent = page.getTextContent.bind(page);
            page.getTextContent = async (...a: Parameters<typeof getTextContent>) => {
              const content = await getTextContent(...a);
              for (const item of content.items) if ("str" in item) item.str = `${item.str}\0`;
              return content;
            };
          }
          const cleanup = page.cleanup.bind(page);
          page.cleanup = (...a: Parameters<typeof cleanup>) => {
            pdfjs.cleaned.push(n);
            return cleanup(...a);
          };
        }
        return page;
      };
      const destroy = doc.loadingTask.destroy.bind(doc.loadingTask);
      doc.loadingTask.destroy = () => {
        pdfjs.destroyed++;
        return destroy();
      };
      return doc;
    }),
  };
});

const { POST } = await import("@/app/api/index/route");
const { listLibrary, readDocument, resetRemarkableClient, renderPage } = await import("@/lib/remarkable");
const { getDocumentProxy } = await import("unpdf");
const { rasterizePdfPage } = await import("@/lib/remarkable/pdf-render");
const { transcribePage, embedText } = await import("@/lib/page-index/models");
const { searchPages } = await import("@/lib/page-index/search");
const { NoObjectGeneratedError } = await import("ai");
const { GatewayInternalServerError } = await import("@ai-sdk/gateway");

const NB = "aaaaaaaa-0000-4000-8000-000000000001";
const SCAN = "cccccccc-0000-4000-8000-000000000001";
const TEXT = "cccccccc-0000-4000-8000-000000000002";
const EPUB = "cccccccc-0000-4000-8000-000000000003";
const page = (i: number) => `bbbbbbbb-0000-4000-8000-00000000000${i}`;
const ink = (n: number) => writeRm({ extra: [writeLine({ tool: 2, color: 0, points: [{ x: 700, y: 300 }, { x: 700 + n, y: 340 }] }) ] });
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function pdfOf(texts: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of texts) {
    const p = doc.addPage([300, 400]);
    if (text) p.drawText(text, { x: 20, y: 300, size: 18, font });
  }
  return doc.save();
}

type PdfSeed = {
  id: string;
  pdf: Uint8Array;
  // redir per page; undefined = inserted page (no PDF page)
  redirs?: (number | undefined)[];
  rm?: Record<number, Uint8Array>;
  parent?: string;
  content?: Record<string, unknown> | null;
  ext?: string;
};

function pdfSeed(s: PdfSeed) {
  const files: Record<string, string | Uint8Array> = { [`${s.id}.${s.ext ?? "pdf"}`]: s.pdf };
  if (s.content !== null) {
    files[`${s.id}.content`] = JSON.stringify(
      s.content ?? {
        cPages: {
          pages: (s.redirs ?? [0]).map((redir, i) => ({
            id: page(i),
            idx: { value: String(i).padStart(3, "a") },
            ...(redir === undefined ? {} : { redir: { value: redir } }),
          })),
        },
      },
    );
  }
  for (const [i, rm] of Object.entries(s.rm ?? {})) files[`${s.id}/${page(Number(i))}.rm`] = rm;
  return {
    id: s.id,
    meta: { visibleName: s.id, type: "DocumentType", parent: s.parent ?? "", lastModified: "1700000000000" },
    files,
  };
}

const nbSeed = {
  id: NB,
  meta: { visibleName: "Notes", type: "DocumentType", parent: "" },
  files: {
    [`${NB}.content`]: JSON.stringify({ cPages: { pages: [{ id: page(1), idx: { value: "ba" } }] } }),
    [`${NB}/${page(1)}.rm`]: ink(5),
  },
};

const ocr = (text: string) => vi.mocked(transcribePage).mockResolvedValue({ object: { ocr: text }, usage: { inputTokens: 5, outputTokens: 1 } });

describe.skipIf(!hasDatabase)("POST /api/index over PDF documents", () => {
  let sql: ReturnType<typeof postgres>;
  const pass = async (body: object = {}) =>
    (await (await POST(new Request("http://localhost/api/index", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body: JSON.stringify(body),
    }))).json()) as Record<string, number | boolean>;
  const versions = () => sql<{ asset_id: string; sha256: string; text: string | null; provenance: string | null; restricted: boolean; unsupported: boolean }[]>`
    SELECT v.asset_id, v.sha256, l.text, l.provenance, v.restricted, v.unsupported FROM page_versions v
    LEFT JOIN page_text_layers l ON l.version_id = v.id ORDER BY v.asset_id, l.provenance`;
  const hidden = async () => (await sql<{ id: string }[]>`SELECT id FROM page_assets WHERE hidden ORDER BY id`).map((r) => r.id);
  const pdfGets = (cloud: ReturnType<typeof fakeCloud>, id: string) =>
    cloud.requests.filter((r) => r.headers.get("rm-filename") === `${id}.pdf`);

  beforeAll(() => {
    sql = postgres(DATABASE_URL, { max: 2 });
  });
  afterAll(async () => {
    await sql.end();
  });
  beforeEach(async () => {
    await sql`TRUNCATE page_chunks, page_text_layers, page_versions, page_assets, index_lease`;
    process.env.REMARKCP_AUTH_SECRET = "test-secret";
    process.env.REMARKABLE_TOKEN = "device-token";
    process.env.DATABASE_URL = DATABASE_URL;
    delete process.env.BLOB_STORE_ID;
    resetRemarkableClient();
    vi.mocked(rasterizePdfPage).mockReset();
    pdfjs.cleaned = [];
    pdfjs.destroyed = 0;
    pdfjs.onGetPage = null;
    vi.mocked(transcribePage).mockReset();
    vi.mocked(embedText).mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {}).mockClear();
  });

  it("indexes notebooks first, then image-only (OCR) and text (native) PDF pages, never EPUB or trash, and makes them searchable", async () => {
    const scan = await pdfOf(["", "scanned"]);
    const cloud = fakeCloud([
      nbSeed,
      pdfSeed({ id: SCAN, pdf: scan, redirs: [0, 1, undefined], rm: { 0: ink(9) } }),
      pdfSeed({ id: TEXT, pdf: await pdfOf(["typed words here"]), redirs: [0], parent: "trash" }),
      pdfSeed({ id: EPUB, pdf: new Uint8Array([1]), ext: "epub", redirs: [0] }),
    ]);
    ocr("receipt for lamp");

    expect(await pass()).toMatchObject({ processed: 3, skipped: 0, failed: 0, done: true });

    expect(pdfGets(cloud, SCAN)).toHaveLength(1);
    const png0 = (await renderPage(SCAN, 1)).png;
    expect(await versions()).toEqual([
      { asset_id: `${NB}/${page(1)}`, sha256: sha(ink(5)), text: "notebook words", provenance: "ocr", restricted: false, unsupported: false },
      { asset_id: `${SCAN}/${page(0)}`, sha256: sha(png0), text: "receipt for lamp", provenance: "ocr", restricted: false, unsupported: false },
      { asset_id: `${SCAN}/${page(1)}`, sha256: expect.any(String), text: "scanned", provenance: "native", restricted: false, unsupported: false },
    ]);
    // the model saw exactly the PNG render_page makes; the native page cost no model call
    expect(vi.mocked(transcribePage).mock.calls.map((c) => c[0])).toEqual([png0]);
    expect(await hidden()).toEqual([]);
    expect(embedText).toHaveBeenCalledWith("receipt for lamp", expect.any(AbortSignal));
    expect((await searchPages("lamp", 5)).map((h) => [h.notebookId, h.pageId, h.provenance])).toEqual([[SCAN, page(0), "ocr"]]);
    expect((await searchPages("scanned", 5)).map((h) => h.provenance)).toEqual(["native"]);
  });

  it("skips unchanged pages without downloading or rendering, and re-OCRs only the page whose ink changed", async () => {
    const pdf = await pdfOf(["", ""]);
    const v1 = fakeCloud([pdfSeed({ id: SCAN, pdf, redirs: [0, 1] })]);
    ocr("one");
    await pass();
    expect(vi.mocked(transcribePage)).toHaveBeenCalledTimes(2);
    expect(pdfGets(v1, SCAN)).toHaveLength(1);

    expect(await pass()).toMatchObject({ processed: 0, skipped: 2, done: true });
    expect(vi.mocked(transcribePage)).toHaveBeenCalledTimes(2);
    expect(pdfGets(v1, SCAN)).toHaveLength(1);

    resetRemarkableClient();
    const v2 = fakeCloud([pdfSeed({ id: SCAN, pdf, redirs: [0, 1], rm: { 1: ink(20) } })]);
    ocr("two");
    expect(await pass()).toMatchObject({ processed: 1, skipped: 1 });
    expect(vi.mocked(transcribePage)).toHaveBeenCalledTimes(3);
    expect(pdfGets(v2, SCAN)).toHaveLength(1);
    expect((await versions()).map((v) => v.text)).toEqual(["one", "one", "two"]);
    const [cur] = await sql`SELECT text FROM page_chunks c JOIN page_assets a ON a.current_version_id = c.version_id WHERE a.id = ${`${SCAN}/${page(1)}`}`;
    expect(cur.text).toBe("two");

    // edit back: the old version serves again without a model call
    resetRemarkableClient();
    fakeCloud([pdfSeed({ id: SCAN, pdf, redirs: [0, 1] })]);
    expect(await pass()).toMatchObject({ processed: 0, skipped: 2 });
    const [back] = await sql`SELECT text FROM page_chunks c JOIN page_assets a ON a.current_version_id = c.version_id WHERE a.id = ${`${SCAN}/${page(1)}`}`;
    expect(back.text).toBe("one");
    expect(vi.mocked(transcribePage)).toHaveBeenCalledTimes(3);
  });

  it("agrees with read_document: a page it OCRed is skipped by PNG hash, and the reverse", async () => {
    fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf(["", ""]), redirs: [0, 1], rm: { 0: ink(7) } })]);
    ocr("via read");
    await readDocument(SCAN, "1");
    expect(vi.mocked(transcribePage)).toHaveBeenCalledTimes(1);

    expect(await pass()).toMatchObject({ processed: 1, skipped: 1 });
    expect(vi.mocked(transcribePage)).toHaveBeenCalledTimes(2);
    const rows = await versions();
    expect(rows.map((r) => r.text)).toEqual(["via read", "via read"]);

    // page 2 was indexed by the pass; read_document now finds it without the model
    expect((await readDocument(SCAN, "2")).pages[0].text).toBe("via read");
    expect(vi.mocked(transcribePage)).toHaveBeenCalledTimes(2);
  });

  it("indexes a PDF never opened on the device as pdf-<n> assets", async () => {
    fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf(["", "typed"]), content: { fileType: "pdf", pageCount: 2 } })]);
    ocr("blank scan");
    expect(await pass()).toMatchObject({ processed: 2, done: true });
    expect((await versions()).map((v) => [v.asset_id, v.provenance])).toEqual([
      [`${SCAN}/pdf-1`, "ocr"],
      [`${SCAN}/pdf-2`, "native"],
    ]);
    expect(await pass()).toMatchObject({ processed: 0, skipped: 2 });
  });

  it("indexes an id-less PDF with pageCount 0 or missing by its page count, and keeps the pages read_document wrote", async () => {
    fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf(["", "typed"]), content: { fileType: "pdf", pageCount: 0 } })]);
    ocr("blank scan");
    await readDocument(SCAN, "1");
    expect((await versions()).map((v) => v.asset_id)).toEqual([`${SCAN}/pdf-1`]);
    expect(await pass()).toMatchObject({ processed: 1, skipped: 1, done: true });
    expect(await hidden()).toEqual([]);
    expect((await searchPages("blank", 5)).map((h) => [h.pageId, h.provenance])).toEqual([["pdf-1", "ocr"]]);
    expect((await searchPages("typed", 5)).map((h) => h.pageId)).toEqual(["pdf-2"]);

    resetRemarkableClient();
    fakeCloud([pdfSeed({ id: TEXT, pdf: await pdfOf(["one", "two"]), content: { fileType: "pdf" } })]);
    expect(await pass()).toMatchObject({ processed: 2, done: true });
  });

  it("opens an id-less PDF lazily: a corrupt one adds nothing and stays clean, a failing download is failed, an oversize one is skipped", async () => {
    fakeCloud([pdfSeed({ id: SCAN, pdf: new Uint8Array([1, 2, 3]), content: { fileType: "pdf" } })]);
    expect(await pass()).toMatchObject({ processed: 0, failed: 0, done: true });
    expect(await versions()).toEqual([]);

    resetRemarkableClient();
    const cloud = fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf(["a"]), content: { fileType: "pdf" } })]);
    const real = cloud.fetchMock.getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      new Headers(init?.headers).get("rm-filename") === `${SCAN}.pdf` ? new Response("", { status: 500 }) : real(input, init)));
    expect(await pass()).toMatchObject({ failed: 1, processed: 0 });

    resetRemarkableClient();
    const big = fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf(["a"]), content: { fileType: "pdf" } })]);
    const actual = await vi.importActual<typeof import("@/lib/remarkable")>("@/lib/remarkable");
    vi.mocked(listLibrary).mockImplementationOnce(async () => {
      const lib = await actual.listLibrary();
      const doc = lib.documents.find((d) => d.id === SCAN) as Document;
      doc.files = doc.files.map((f) => (f.id.endsWith(".pdf") ? { ...f, size: 201 * 1024 * 1024 } : f));
      return lib;
    });
    expect(await pass()).toMatchObject({ processed: 0, failed: 0, done: true });
    expect(pdfGets(big, SCAN)).toHaveLength(0);
  });

  it("downloads an id-less PDF only when its page count is unknown, and not at all past the deadline", async () => {
    // a positive pageCount needs no download, however many passes run
    const known = fakeCloud([pdfSeed({ id: TEXT, pdf: await pdfOf(["one", "two"]), content: { fileType: "pdf", pageCount: 2 } })]);
    expect(await pass()).toMatchObject({ processed: 2, done: true });
    expect(pdfGets(known, TEXT)).toHaveLength(1); // fetched once to read the page text
    expect(await pass()).toMatchObject({ processed: 0, skipped: 2, done: true });
    expect(pdfGets(known, TEXT)).toHaveLength(1);

    // past the deadline an unknown count is not opened; the pages stay visible
    resetRemarkableClient();
    const zero = fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf(["", "typed"]), content: { fileType: "pdf", pageCount: 0 } })]);
    ocr("blank scan");
    await readDocument(SCAN, "1");
    const before = pdfGets(zero, SCAN).length;
    const actual = await vi.importActual<typeof import("@/lib/remarkable")>("@/lib/remarkable");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.mocked(listLibrary).mockImplementationOnce(async () => {
      const lib = await actual.listLibrary();
      vi.setSystemTime(Date.now() + 10 * 60 * 1000);
      return lib;
    });
    try {
      expect(await pass()).toMatchObject({ processed: 0, done: false, documentsRemaining: 1 });
    } finally {
      vi.useRealTimers();
    }
    expect(pdfGets(zero, SCAN)).toHaveLength(before);
    expect(await hidden()).toEqual([]);
    expect(await pass()).toMatchObject({ processed: 1, skipped: 1, done: true });
  });

  it("treats a truncated PDF download as transient, not as an unreadable PDF", async () => {
    const cloud = fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf(["a"]), redirs: [0] })]);
    const real = cloud.fetchMock.getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await real(input, init);
      return new Headers(init?.headers).get("rm-filename") === `${SCAN}.pdf` ? new Response((await res.arrayBuffer()).slice(0, 10)) : res;
    }));
    expect(await pass()).toMatchObject({ failed: 1, unsupported: 0 });
    expect(await versions()).toEqual([]);
  });

  it("stores a text-layer page without rendering or a PNG, keyed by its input key, and skips it without a download", async () => {
    const cloud = fakeCloud([pdfSeed({ id: TEXT, pdf: await pdfOf(["typed words", ""]), redirs: [0, 1], rm: { 0: ink(5) } })]);
    ocr("scan");
    expect(await pass()).toMatchObject({ processed: 2, failed: 0, done: true });
    const rows = await sql<{ asset_id: string; sha256: string; entry_hash: string; blob_key: string | null }[]>`
      SELECT asset_id, sha256, entry_hash, blob_key FROM page_versions ORDER BY asset_id`;
    expect(rows[0]).toEqual({ asset_id: `${TEXT}/${page(0)}`, sha256: rows[0].entry_hash, entry_hash: expect.stringMatching(/^pdf:/), blob_key: null });
    expect(rows[1].sha256).not.toBe(rows[1].entry_hash);
    expect(vi.mocked(transcribePage)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(rasterizePdfPage)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(rasterizePdfPage).mock.calls[0][1]).toBe(2);
    // the ink of the text page was never downloaded
    expect(cloud.requests.filter((r) => r.headers.get("rm-filename") === `${TEXT}/${page(0)}.rm`)).toHaveLength(0);
    expect(await pass()).toMatchObject({ processed: 0, skipped: 2 });
  });

  it("restricts a text-layer page with credential-looking text", async () => {
    fakeCloud([pdfSeed({ id: TEXT, pdf: await pdfOf(["password: hunter2"]), redirs: [0] })]);
    expect(await pass()).toMatchObject({ restricted: 1, processed: 0, done: true });
    expect(JSON.parse(vi.mocked(console.warn).mock.calls.at(-1)![0] as string)).toMatchObject({ event: "index_page_marked", reason: "credentials", outcome: "restricted" });
  });

  it("marks an ink .rm over the size cap unsupported without downloading it", async () => {
    const cloud = fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf([""]), rm: { 0: ink(4) } })]);
    const actual = await vi.importActual<typeof import("@/lib/remarkable")>("@/lib/remarkable");
    vi.mocked(listLibrary).mockImplementationOnce(async () => {
      const lib = await actual.listLibrary();
      const doc = lib.documents.find((d) => d.id === SCAN) as Document;
      doc.files = doc.files.map((f) => (f.id.endsWith(".rm") ? { ...f, size: 60 * 1024 * 1024 } : f));
      return lib;
    });
    expect(await pass()).toMatchObject({ unsupported: 1, failed: 0, done: true });
    expect(cloud.requests.filter((r) => r.headers.get("rm-filename")?.endsWith(".rm"))).toHaveLength(0);
    expect(JSON.parse(vi.mocked(console.warn).mock.calls.at(-1)![0] as string)).toMatchObject({ reason: "rm_oversize" });
  });

  it("counts PDFs in documentsRemaining when a limited pass stops in the notebook loop", async () => {
    fakeCloud([nbSeed, pdfSeed({ id: SCAN, pdf: await pdfOf(["x"]), redirs: [0] })]);
    expect(await pass({ limit: 1 })).toMatchObject({ processed: 1, done: false });
    vi.mocked(console.warn).mockClear();
    await sql`TRUNCATE page_chunks, page_text_layers, page_versions, page_assets`;
    expect(await pass({ limit: 1 })).toMatchObject({ documentsRemaining: 1 });
  });

  it("skips page ids that are not UUIDs and marks pages beyond the PDF or before its first unsupported", async () => {
    const files = {
      id: SCAN,
      pdf: await pdfOf([""]),
      content: { cPages: { pages: [
        { id: "../x", idx: { value: "a" }, redir: { value: 0 } },
        { id: page(1), idx: { value: "b" }, redir: { value: 5 } },
        { id: page(2), idx: { value: "c" }, redir: { value: -2 } },
      ] } },
    };
    fakeCloud([pdfSeed(files)]);
    expect(await pass()).toMatchObject({ unsupported: 2, processed: 0, skipped: 0, failed: 0, done: true });
    expect(vi.mocked(transcribePage)).not.toHaveBeenCalled();
    expect((await versions()).map((v) => [v.asset_id, v.unsupported])).toEqual([
      [`${SCAN}/${page(1)}`, true],
      [`${SCAN}/${page(2)}`, true],
    ]);
    expect(await pass()).toMatchObject({ unsupported: 2, done: true });
  });

  it("hides a PDF's pages when it is trashed or deleted, but not when its walk fails", async () => {
    const pdf = await pdfOf(["", ""]);
    fakeCloud([nbSeed, pdfSeed({ id: SCAN, pdf, redirs: [0, 1] })]);
    ocr("x");
    await pass();
    const pdfAssets = [`${SCAN}/${page(0)}`, `${SCAN}/${page(1)}`];

    // source download fails: pages stay visible, pass not done-clean
    resetRemarkableClient();
    const broken = fakeCloud([nbSeed, pdfSeed({ id: SCAN, pdf, redirs: [0, 1], rm: { 1: ink(3) } })]);
    const real = broken.fetchMock.getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      new Headers(init?.headers).get("rm-filename") === `${SCAN}.pdf` ? new Response("", { status: 500 }) : real(input, init)));
    expect(await pass()).toMatchObject({ failed: 1, done: true });
    expect(await hidden()).toEqual([]);

    // trashed: hidden on the next clean pass
    resetRemarkableClient();
    fakeCloud([nbSeed, pdfSeed({ id: SCAN, pdf, redirs: [0, 1], parent: "trash" })]);
    await pass();
    expect(await hidden()).toEqual(pdfAssets);

    // restored: visible again
    resetRemarkableClient();
    fakeCloud([nbSeed, pdfSeed({ id: SCAN, pdf, redirs: [0, 1] })]);
    await pass();
    expect(await hidden()).toEqual([]);

    // deleted from the cloud
    resetRemarkableClient();
    fakeCloud([nbSeed]);
    await pass();
    expect(await hidden()).toEqual(pdfAssets);
    expect(await sql`SELECT hidden FROM page_assets WHERE id = ${`${NB}/${page(1)}`}`).toEqual([{ hidden: false }]);
  });

  it("marks pages of a corrupt PDF unsupported without blocking hiding of a deleted notebook, and keeps pages visible when content is unreadable", async () => {
    fakeCloud([nbSeed, pdfSeed({ id: SCAN, pdf: await pdfOf(["", ""]), redirs: [0, 1] })]);
    ocr("x");
    await pass();
    resetRemarkableClient();
    const broken = new Uint8Array([1, 2, 3]);
    fakeCloud([pdfSeed({ id: SCAN, pdf: broken, redirs: [0, 1] })]);
    expect(await pass()).toMatchObject({ unsupported: 2, failed: 0, done: true });
    expect(await hidden()).toEqual([`${NB}/${page(1)}`]);
    const unsupported = await sql`SELECT count(*)::int AS n FROM page_versions WHERE unsupported AND entry_hash LIKE 'pdf:%'`;
    expect(unsupported).toEqual([{ n: 2 }]);
    expect(await pass()).toMatchObject({ unsupported: 2, failed: 0 });
    resetRemarkableClient();
    fakeCloud([nbSeed, pdfSeed({ id: SCAN, pdf: await pdfOf(["", ""]), content: null })]);
    expect(await pass()).toMatchObject({ failed: 0, done: true });
    expect(await hidden()).toEqual([]);
  });

  it("does not let one broken PDF stop later PDFs in a limited pass", async () => {
    fakeCloud([
      pdfSeed({ id: SCAN, pdf: new Uint8Array([1, 2, 3]), redirs: [0, 1] }),
      pdfSeed({ id: TEXT, pdf: await pdfOf(["typed words"]), redirs: [0] }),
    ]);
    expect(await pass({ limit: 3 })).toMatchObject({ unsupported: 2, processed: 1, failed: 0, done: true });
  });

  it("marks an unparseable .rm unsupported without retrying it", async () => {
    const cloud = fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf([""]), rm: { 0: Buffer.from("not an rm file") } })]);
    expect(await pass()).toMatchObject({ unsupported: 1, done: true });
    expect(await pass()).toMatchObject({ unsupported: 1, processed: 0 });
    expect(cloud.requests.filter((r) => r.headers.get("rm-filename")?.endsWith(".rm"))).toHaveLength(1);
    expect(pdfGets(cloud, SCAN)).toHaveLength(1);
  });

  it("stores credential-looking OCR as restricted, and counts model rejections until unsupported", async () => {
    fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf(["", "", ""]), redirs: [0, 1, 2] })]);
    vi.mocked(transcribePage)
      .mockResolvedValueOnce({ object: { ocr: "password: hunter2" } })
      .mockRejectedValue(new NoObjectGeneratedError({ message: "bad", response: {} as never, usage: {} as never, finishReason: "other" }));
    expect(await pass()).toMatchObject({ restricted: 1, processed: 0, failed: 2 });
    await pass();
    expect(await pass()).toMatchObject({ unsupported: 2, restricted: 1, done: true });
    const rows = await versions();
    expect(rows.filter((r) => r.restricted)).toHaveLength(1);
    expect(rows.filter((r) => r.unsupported)).toHaveLength(2);
    expect(rows.every((r) => r.text === null)).toBe(true);
    expect(await sql`SELECT 1 FROM page_chunks`).toEqual([]);
  });

  it("counts a failed .rm download as failed and keeps the pages visible", async () => {
    const cloud = fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf([""]), rm: { 0: ink(4) } })]);
    const real = cloud.fetchMock.getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      new Headers(init?.headers).get("rm-filename")?.endsWith(".rm") ? new Response("", { status: 500 }) : real(input, init)));
    expect(await pass()).toMatchObject({ failed: 1, processed: 0, done: true });
    expect(await sql`SELECT 1 FROM page_assets WHERE hidden`).toEqual([]);
    expect(transcribePage).not.toHaveBeenCalled();
  });

  it("counts other model errors as failed and keeps going", async () => {
    fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf(["", ""]), redirs: [0, 1] })]);
    vi.mocked(transcribePage).mockRejectedValue(new Error("down"));
    expect(await pass()).toMatchObject({ failed: 2, done: true });
    expect(await hidden()).toEqual([]);
  });

  it("respects the limit across PDF pages and finishes on the next pass", async () => {
    fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf(["", ""]), redirs: [0, 1] })]);
    ocr("x");
    expect(await pass({ limit: 1 })).toMatchObject({ processed: 1, done: false, documentsRemaining: 1 });
    expect(await pass({ limit: 1 })).toMatchObject({ processed: 1, skipped: 1, done: true });
  });

  it("skips a source PDF over 200 MiB with a log line and keeps its pages visible", async () => {
    fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf([""]) })]);
    ocr("x");
    await pass();
    const actual = await vi.importActual<typeof import("@/lib/remarkable")>("@/lib/remarkable");
    vi.mocked(listLibrary).mockImplementationOnce(async () => {
      const lib = await actual.listLibrary();
      const doc = lib.documents.find((d) => d.id === SCAN) as Document;
      doc.files = doc.files.map((f) => (f.id.endsWith(".pdf") ? { ...f, size: 201 * 1024 * 1024, hash: "changed" } : f));
      return lib;
    });
    const warn = vi.mocked(console.warn);
    expect(await pass()).toMatchObject({ processed: 0, failed: 0, done: true });
    expect(JSON.parse(warn.mock.calls.at(-1)![0] as string)).toEqual({ event: "index_pdf_skipped", reason: "oversize", docId: SCAN, size: 201 * 1024 * 1024 });
    expect(await hidden()).toEqual([]);
  });
  const failedLogs = () =>
    vi.mocked(console.warn).mock.calls.flatMap(([l]) => {
      try {
        const line = JSON.parse(l as string);
        return line.event === "index_page_failed" ? [line] : [];
      } catch {
        return []; // pdf.js warnings are plain text
      }
    });

  it("cleans every pdf.js page up after use (rendered, text, failed) and destroys the document once", async () => {
    fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf(["", "typed", ""]), redirs: [0, 1, 2] })]);
    ocr("scan");
    vi.mocked(transcribePage).mockRejectedValueOnce(new Error("socket"));
    expect(await pass()).toMatchObject({ processed: 2, failed: 1 });
    // rendered pages are cleaned by the render and again by the route; the text page once
    expect(pdfjs.cleaned.sort()).toEqual([1, 1, 2, 3, 3]);
    expect(pdfjs.destroyed).toBe(1);
  });

  it("destroys the document when the pass stops early or the lease is lost", async () => {
    fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf(["", ""]), redirs: [0, 1] })]);
    ocr("x");
    expect(await pass({ limit: 1 })).toMatchObject({ done: false });
    expect(pdfjs.destroyed).toBe(1);

    await sql`TRUNCATE page_chunks, page_text_layers, page_versions, page_assets, index_lease`;
    vi.mocked(transcribePage).mockImplementation(async () => {
      await sql`UPDATE index_lease SET holder = 'other'`;
      return { object: { ocr: "x" }, usage: {} } as never;
    });
    expect(await pass()).toEqual({ error: "busy" });
    expect(pdfjs.destroyed).toBe(2);
  });

  it("ends a pass after 40 PDF pages with done false and finishes on the next", async () => {
    const texts = Array.from({ length: 41 }, (_, i) => `page ${i}`);
    const pages = texts.map((_, i) => ({ id: `bbbbbbbb-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`, idx: { value: String(i).padStart(3, "a") }, redir: { value: i } }));
    fakeCloud([pdfSeed({ id: TEXT, pdf: await pdfOf(texts), content: { cPages: { pages } } })]);
    expect(await pass()).toMatchObject({ processed: 40, done: false, documentsRemaining: 1 });
    expect(await pass()).toMatchObject({ processed: 1, skipped: 40, done: true });
  });

  it("logs and counts a failing PDF page under its input key, marks it unsupported after 3, and a limited pass then reaches later pages", async () => {
    const bad = ink(1);
    fakeCloud([
      pdfSeed({ id: SCAN, pdf: await pdfOf(["", ""]), redirs: [0, 1], rm: { 0: bad } }),
    ]);
    ocr("good page");
    // pdf.js cannot read page 1: about the page, so counted
    pdfjs.onGetPage = (n) => {
      if (n === 1) throw new TypeError("bad page");
    };
    const failures = () => sql<{ asset_id: string; sha256: string; entry_hash: string; failures: number; unsupported: boolean }[]>`
      SELECT asset_id, sha256, entry_hash, failures, unsupported FROM page_versions WHERE failures > 0`;

    expect(await pass({ limit: 1 })).toMatchObject({ failed: 1, processed: 0, done: false });
    const [row] = await failures();
    expect(row).toMatchObject({ asset_id: `${SCAN}/${page(0)}`, failures: 1, unsupported: false });
    expect(row.sha256).toBe(row.entry_hash);
    expect(row.sha256).toMatch(/^pdf:[0-9a-f]{64}:1:[0-9a-f]{64}$/);
    expect(failedLogs()).toEqual([{ event: "index_page_failed", reason: "error", error: "TypeError", assetId: row.asset_id, entryHash: row.sha256 }]);

    expect(await pass({ limit: 1 })).toMatchObject({ failed: 1, processed: 0 });
    expect(await pass({ limit: 1 })).toMatchObject({ failed: 1, processed: 0 });
    expect(await failures()).toEqual([expect.objectContaining({ failures: 3, unsupported: true })]);

    // known unsupported costs no attempt: the limit reaches page 2 and no render is tried for page 1
    vi.mocked(rasterizePdfPage).mockClear();
    expect(await pass({ limit: 1 })).toMatchObject({ unsupported: 1, processed: 1, failed: 0, done: true });
    expect(vi.mocked(rasterizePdfPage).mock.calls.map((c) => c[1])).toEqual([2]);
    expect(failedLogs()).toHaveLength(3);
  });

  it("a PDF page that failed once and then succeeds is current, searchable and skipped without a render", async () => {
    fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf([""]), redirs: [0] })]);
    ocr("recovered words");
    pdfjs.onGetPage = () => {
      pdfjs.onGetPage = null;
      throw new Error("bad page");
    };
    expect(await pass()).toMatchObject({ failed: 1 });
    expect(await pass()).toMatchObject({ processed: 1, failed: 0 });
    expect((await searchPages("recovered", 5)).map((h) => h.pageId)).toEqual([page(0)]);
    const [cur] = await sql`SELECT v.failures, v.unsupported, l.text FROM page_assets a
      JOIN page_versions v ON v.id = a.current_version_id JOIN page_text_layers l ON l.version_id = v.id`;
    expect(cur).toMatchObject({ failures: 0, unsupported: false, text: "recovered words" });

    vi.mocked(rasterizePdfPage).mockClear();
    expect(await pass()).toMatchObject({ processed: 0, skipped: 1, failed: 0 });
    expect(vi.mocked(rasterizePdfPage)).not.toHaveBeenCalled();
  });

  it("does not count a transient model error on a PDF page", async () => {
    fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf([""]), redirs: [0] })]);
    for (let i = 0; i < 4; i++) {
      vi.mocked(transcribePage).mockRejectedValueOnce(new GatewayInternalServerError({ statusCode: 503 }));
      expect(await pass()).toMatchObject({ failed: 1, unsupported: 0 });
    }
    expect(await sql`SELECT * FROM page_versions WHERE unsupported OR failures > 0`).toEqual([]);
    expect(failedLogs().map((l) => l.reason)).toEqual(Array(4).fill("model_error"));
  });

  it("does not count render errors, and a failing cleanup does not replace the real error", async () => {
    fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf([""]), redirs: [0] })]);
    for (let i = 0; i < 4; i++) {
      let calls = 0;
      // the second getPage is the cleanup in the finally
      pdfjs.onGetPage = () => {
        if (++calls === 2) throw new Error("cleanup boom");
      };
      vi.mocked(rasterizePdfPage).mockRejectedValueOnce(Object.assign(new Error("canvas gone"), { name: "RenderBoom" }));
      expect(await pass()).toMatchObject({ failed: 1, unsupported: 0 });
    }
    expect(await sql`SELECT * FROM page_versions`).toEqual([]);
    expect(failedLogs()).toEqual(Array(4).fill(expect.objectContaining({ reason: "render", error: "RenderBoom" })));
  });

  it("does not count a Blob or database failure while storing a PDF page", async () => {
    fakeCloud([pdfSeed({ id: TEXT, pdf: await pdfOf(["typed words"]), redirs: [0] })]);
    await sql`CREATE FUNCTION fail_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$`;
    await sql`CREATE TRIGGER fail_insert BEFORE INSERT ON page_versions FOR EACH ROW EXECUTE FUNCTION fail_insert()`;
    try {
      for (let i = 0; i < 4; i++) expect(await pass()).toMatchObject({ failed: 1, processed: 0 });
    } finally {
      await sql`DROP TRIGGER fail_insert ON page_versions`;
      await sql`DROP FUNCTION fail_insert()`;
    }
    expect(await sql`SELECT * FROM page_versions`).toEqual([]);
    expect(failedLogs().map((l) => l.reason)).toEqual(Array(4).fill("storage"));
    expect(await pass()).toMatchObject({ processed: 1, failed: 0 });
  });

  it("strips NUL from PDF text, which Postgres rejects", async () => {
    fakeCloud([pdfSeed({ id: TEXT, pdf: await pdfOf(["typed words"]), redirs: [0] })]);
    pdfjs.nul = true;
    try {
      expect(await pass()).toMatchObject({ processed: 1, failed: 0 });
    } finally {
      pdfjs.nul = false;
    }
    expect(await sql`SELECT text FROM page_text_layers`).toEqual([{ text: "typed words" }]);
  });

  it("counts a Postgres data error (SQLSTATE 22xxx) instead of treating it as storage", async () => {
    fakeCloud([pdfSeed({ id: TEXT, pdf: await pdfOf(["typed words"]), redirs: [0] })]);
    await sql`CREATE FUNCTION bad_data() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'bad data' USING ERRCODE = '22021'; END $$`;
    await sql`CREATE TRIGGER bad_data BEFORE INSERT ON page_text_layers FOR EACH ROW EXECUTE FUNCTION bad_data()`;
    try {
      for (let i = 0; i < 3; i++) expect(await pass()).toMatchObject({ failed: 1, processed: 0 });
    } finally {
      await sql`DROP TRIGGER bad_data ON page_text_layers`;
      await sql`DROP FUNCTION bad_data()`;
    }
    expect(failedLogs().map((l) => l.reason)).toEqual(Array(3).fill("error"));
    expect(await sql`SELECT failures, unsupported FROM page_versions`).toEqual([{ failures: 3, unsupported: true }]);
  });

  it("stops a PDF that cannot be opened after one log line, without counting its pages or using up the limit", async () => {
    fakeCloud([
      pdfSeed({ id: SCAN, pdf: await pdfOf(["", ""]), redirs: [0, 1] }),
      pdfSeed({ id: TEXT, pdf: await pdfOf(["typed words"]), redirs: [0] }),
    ]);
    vi.mocked(getDocumentProxy).mockRejectedValueOnce(new RangeError("Array buffer allocation failed"));
    expect(await pass({ limit: 1 })).toMatchObject({ failed: 1, processed: 1, done: true });
    expect(vi.mocked(rasterizePdfPage)).not.toHaveBeenCalled();
    expect(await sql`SELECT * FROM page_versions WHERE failures > 0 OR unsupported`).toEqual([]);
    expect(vi.mocked(console.warn).mock.calls.map((c) => JSON.parse(c[0] as string))).toEqual([
      { event: "index_pdf_failed", docId: SCAN, error: "RangeError" },
    ]);
    // the failed PDF's pages stay visible, and it is tried again next pass
    expect(await hidden()).toEqual([]);
    ocr("scan words");
    expect(await pass()).toMatchObject({ processed: 2, skipped: 1, failed: 0, done: true });
  });

  it("logs an id-less PDF that fails while its pages are counted", async () => {
    fakeCloud([pdfSeed({ id: SCAN, pdf: await pdfOf(["a"]), content: { fileType: "pdf" } })]);
    vi.mocked(getDocumentProxy).mockRejectedValueOnce(new RangeError("alloc"));
    expect(await pass()).toMatchObject({ failed: 1, done: true });
    expect(vi.mocked(console.warn).mock.calls.map((c) => JSON.parse(c[0] as string))).toEqual([
      { event: "index_pdf_failed", docId: SCAN, error: "RangeError" },
    ]);
  });
});
