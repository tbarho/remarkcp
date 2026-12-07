import { createHash } from "node:crypto";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDocument, renderPage, resetRemarkableClient } from "@/lib/remarkable";
import { getSql } from "@/lib/page-index";
import { fakeCloud } from "./fake-cloud";
import { writeLegacyRm } from "./rm-write";

vi.mock("@/lib/page-index/models", async (orig) => ({
  ...(await orig<typeof import("@/lib/page-index/models")>()),
  ocrPageWithUsage: vi.fn(),
}));
vi.mock("@/lib/remarkable/pdf-render", async (orig) => {
  const actual = await orig<typeof import("@/lib/remarkable/pdf-render")>();
  return { ...actual, rasterizePdfPage: vi.fn(actual.rasterizePdfPage) };
});

const { ocrPageWithUsage } = await import("@/lib/page-index/models");
const { rasterizePdfPage } = await import("@/lib/remarkable/pdf-render");

const DOC = "80000000-0000-0000-0000-000000000000";
const pageId = (i: number) => `8100000${i.toString().padStart(2, "0")}-0000-0000-0000-000000000000`;
const sql = getSql()!;
const sha = (png: Uint8Array) => createHash("sha256").update(png).digest("hex");

// "" = image-only page (blank), otherwise a page with that text layer
async function pdfOf(texts: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of texts) {
    const page = doc.addPage([300, 400]);
    if (text) page.drawText(text, { x: 20, y: 300, size: 18, font });
  }
  return doc.save();
}

const stroke = writeLegacyRm(5, [
  [{ tool: 2, color: 0, points: [{ x: 700, y: 300 }, { x: 760, y: 340 }] }],
]);

function seed(opts: {
  fileType?: string;
  pdf?: Uint8Array;
  redirs: (number | undefined)[];
  rm?: Record<number, Uint8Array>;
}) {
  const fileType = opts.fileType ?? "pdf";
  const files: Record<string, string | Uint8Array> = {
    [`${DOC}.content`]: JSON.stringify({
      fileType,
      cPages: {
        pages: opts.redirs.map((redir, i) => ({
          id: pageId(i),
          idx: { value: String(i).padStart(3, "a") },
          ...(redir === undefined ? {} : { redir: { value: redir } }),
        })),
      },
    }),
  };
  if (opts.pdf) files[`${DOC}.${fileType}`] = opts.pdf;
  for (const [i, rm] of Object.entries(opts.rm ?? {})) files[`${DOC}/${pageId(Number(i))}.rm`] = rm;
  return fakeCloud([
    {
      id: DOC,
      meta: { visibleName: "Journal", type: "DocumentType", parent: "", lastModified: "1700000000000" },
      files,
    },
  ]);
}

const install = (cloud: ReturnType<typeof fakeCloud>) => cloud;

const ocr = (text: string, usage?: { inputTokens: number; outputTokens: number }) =>
  vi.mocked(ocrPageWithUsage).mockResolvedValue({ object: { ocr: text }, usage });
const rows = () => sql<{ sha256: string; text: string; restricted: boolean }[]>`SELECT sha256, text, restricted FROM pdf_page_ocr`;

beforeEach(async () => {
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  resetRemarkableClient();
  vi.mocked(ocrPageWithUsage).mockReset();
  vi.mocked(rasterizePdfPage).mockClear();
  await sql`DELETE FROM pdf_page_ocr`;
});

afterEach(() => {
  resetRemarkableClient();
  delete process.env.REMARKABLE_TOKEN;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("read_document OCR fallback", () => {
  it("OCRs only the empty-text PDF page, from the PNG render_page makes, and caches it by hash", async () => {
    install(seed({ pdf: await pdfOf(["typed", ""]), redirs: [0, 1], rm: { 1: stroke } }));
    ocr("scanned words", { inputTokens: 1200, outputTokens: 34 });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const doc = await readDocument(DOC);

    expect(doc.pages.map(({ page, text, source }) => ({ page, text, source }))).toEqual([
      { page: 1, text: "typed", source: undefined },
      { page: 2, text: "scanned words", source: "ocr" },
    ]);
    expect(doc.message).toBeUndefined();
    expect(ocrPageWithUsage).toHaveBeenCalledTimes(1);
    const [png, signal] = vi.mocked(ocrPageWithUsage).mock.calls[0];
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(png).toEqual((await renderPage(DOC, 2)).png);
    expect(await rows()).toEqual([{ sha256: sha(png), text: "scanned words", restricted: false }]);
    expect(log).toHaveBeenCalledWith("pdf_ocr usage", 1200, 34);
  });

  it("serves a repeat read from the cache without calling the model", async () => {
    install(seed({ pdf: await pdfOf([""]), redirs: [0] }));
    ocr(" cached text ");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await readDocument(DOC);
    expect(log).toHaveBeenCalledWith("pdf_ocr usage", 0, 0);
    const again = await readDocument(DOC);
    expect(again.pages[0]).toMatchObject({ text: "cached text", source: "ocr" });
    expect(ocrPageWithUsage).toHaveBeenCalledTimes(1);
    expect(await rows()).toHaveLength(1);
  });

  it("appends typed .rm text after OCR text", async () => {
    install(
      seed({
        pdf: await pdfOf([""]),
        redirs: [0],
        rm: { 0: (await import("./rm-write")).writeRm({ paragraphs: [{ text: "typed note" }] }) },
      }),
    );
    ocr("scan");
    expect((await readDocument(DOC)).pages[0]).toMatchObject({ text: "scan\ntyped note", source: "ocr" });
  });

  it("stores a credential-looking page as restricted and never returns it", async () => {
    install(seed({ pdf: await pdfOf([""]), redirs: [0] }));
    ocr("my password: hunter2");
    const doc = await readDocument(DOC);
    expect(doc.pages[0].text).toBe("");
    expect(doc.pages[0].source).toBeUndefined();
    expect(doc.message).toBeUndefined();
    expect(await rows()).toMatchObject([{ text: "", restricted: true }]);
    // cached restricted: still ''
    expect((await readDocument(DOC)).pages[0].text).toBe("");
    expect(ocrPageWithUsage).toHaveBeenCalledTimes(1);
  });

  it("caches a blank page as empty without a source marker", async () => {
    install(seed({ pdf: await pdfOf([""]), redirs: [0] }));
    ocr("   ");
    const doc = await readDocument(DOC);
    expect(doc.pages[0]).toEqual({ page: 1, text: "", highlights: [] });
    expect(await rows()).toMatchObject([{ text: "", restricted: false }]);
  });

  it("does not OCR pages with PDF text, notebooks, EPUB or pages beyond the PDF", async () => {
    install(seed({ pdf: await pdfOf(["text"]), redirs: [0, 7] }));
    const doc = await readDocument(DOC);
    expect(doc.pages.map((p) => p.text)).toEqual(["text", ""]);
    install(seed({ fileType: "epub", pdf: new Uint8Array([1]), redirs: [0] }));
    await readDocument(DOC);
    install(seed({ fileType: "notebook", redirs: [undefined], rm: { 0: stroke } }));
    await readDocument(DOC);
    expect(ocrPageWithUsage).not.toHaveBeenCalled();
  });

  it("returns '' with a message when the model fails, and caches nothing", async () => {
    install(seed({ pdf: await pdfOf(["", "x"]), redirs: [0, 1] }));
    vi.mocked(ocrPageWithUsage).mockRejectedValue(new Error("gateway down"));
    const doc = await readDocument(DOC);
    expect(doc.pages.map((p) => p.text)).toEqual(["", "x"]);
    expect(doc.message).toBe("some pages could not be OCRed");
    expect(await rows()).toEqual([]);
  });

  it("returns '' with a message when the render fails", async () => {
    install(seed({ pdf: await pdfOf(["", ""]), redirs: [0, 1] }));
    vi.mocked(rasterizePdfPage).mockRejectedValueOnce(new Error("canvas"));
    vi.mocked(rasterizePdfPage).mockRejectedValueOnce("boom");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const doc = await readDocument(DOC);
    expect(doc.pages.map((p) => p.text)).toEqual(["", ""]);
    expect(doc.message).toBe("some pages could not be OCRed");
    expect(warn.mock.calls).toEqual(
      expect.arrayContaining([
        ["read_document: pdf page render failed", "Error"],
        ["read_document: pdf page render failed", "unknown"],
      ]),
    );
    expect(ocrPageWithUsage).not.toHaveBeenCalled();
  });

  it("skips OCR without a database", async () => {
    const url = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      install(seed({ pdf: await pdfOf([""]), redirs: [0] }));
      const doc = await readDocument(DOC);
      expect(doc.pages[0].text).toBe("");
      expect(doc.message).toBe("some pages could not be OCRed");
      expect(ocrPageWithUsage).not.toHaveBeenCalled();
    } finally {
      process.env.DATABASE_URL = url;
    }
  });

  it("degrades when the cache table is missing", async () => {
    await sql`ALTER TABLE pdf_page_ocr RENAME TO pdf_page_ocr_off`;
    try {
      install(seed({ pdf: await pdfOf([""]), redirs: [0] }));
      ocr("text");
      const doc = await readDocument(DOC);
      expect(doc.pages[0].text).toBe("");
      expect(doc.message).toBe("some pages could not be OCRed");
    } finally {
      await sql`ALTER TABLE pdf_page_ocr_off RENAME TO pdf_page_ocr`;
    }
  });

  it("OCRs at most 20 pages and downloads the source PDF once", async () => {
    // text-free pages that render differently, so each needs its own OCR
    const src = await PDFDocument.create();
    for (let i = 0; i < 25; i++) src.addPage([300, 400]).drawRectangle({ x: 10, y: 10, width: 10 + i * 8, height: 20 });
    const pdf = await src.save();
    const cloud = install(seed({ pdf, redirs: Array.from({ length: 25 }, (_, i) => i) }));
    ocr("page");
    const doc = await readDocument(DOC);
    expect(doc.pages).toHaveLength(20);
    expect(doc.truncated).toBe(true);
    expect(doc.nextPage).toBe(21);
    expect(ocrPageWithUsage).toHaveBeenCalledTimes(20);
    expect(await rows()).toHaveLength(20);
    expect(rasterizePdfPage).toHaveBeenCalledTimes(20);
    const pdfFetches = cloud.requests.filter((r) => r.headers.get("rm-filename") === `${DOC}.pdf`);
    expect(pdfFetches).toHaveLength(1);
  }, 60_000);
});
