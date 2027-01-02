import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemarkableError, renderPage, resetRemarkableClient } from "@/lib/remarkable";
import { getDocumentProxy, renderPageAsImage } from "unpdf";
import { inkPageSize, rasterizePdfPage, renderPdfBackground } from "@/lib/remarkable/pdf-render";
import { fakeCloud } from "./fake-cloud";
import { pngPixels } from "./png-pixels";
import { writeLegacyRm } from "./rm-write";

const DOC = "70000000-0000-0000-0000-000000000000";
const P1 = "71000000-0000-0000-0000-000000000000";
const P2 = "72000000-0000-0000-0000-000000000000";
const P3 = "73000000-0000-0000-0000-000000000000";

beforeEach(() => {
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  resetRemarkableClient();
});

afterEach(() => {
  resetRemarkableClient();
  delete process.env.REMARKABLE_TOKEN;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// One page, w x h pt, with a solid black box of box = [x, y, w, h] in PDF space (origin bottom left).
async function pdfWithBox(w: number, h: number, box: number[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([w, h]);
  page.drawRectangle({ x: box[0], y: box[1], width: box[2], height: box[3], color: rgb(0, 0, 0) });
  return doc.save();
}

const stroke = (tool: number, from: [number, number], to: [number, number]) =>
  writeLegacyRm(5, [[{ tool, color: 0, points: [{ x: from[0], y: from[1] }, { x: to[0], y: to[1] }] }]]);

function seedDoc(opts: {
  fileType?: string;
  pdf?: Uint8Array;
  pages: { id: string; redir?: number }[];
  rm?: Record<string, Uint8Array>;
}) {
  const files: Record<string, string | Uint8Array> = {
    [`${DOC}.content`]: JSON.stringify({
      fileType: opts.fileType ?? "pdf",
      cPages: {
        pages: opts.pages.map((p, i) => ({
          id: p.id,
          idx: { value: String.fromCharCode(97 + i) },
          ...(p.redir === undefined ? {} : { redir: { value: p.redir } }),
        })),
      },
    }),
  };
  if (opts.pdf) files[`${DOC}.${opts.fileType ?? "pdf"}`] = opts.pdf;
  for (const [pageId, rm] of Object.entries(opts.rm ?? {})) files[`${DOC}/${pageId}.rm`] = rm;
  return fakeCloud([
    {
      id: DOC,
      meta: { visibleName: "Journal", type: "DocumentType", parent: "", lastModified: "1700000000000" },
      files,
    },
  ]);
}

describe("inkPageSize", () => {
  it("scales points by 226/72 in both directions", () => {
    expect(inkPageSize(72, 144)).toEqual({ width: 226, height: 452 });
    const a = inkPageSize(1053.12, 1404);
    expect(a.width).toBeCloseTo(3305.63, 2);
    expect(a.height).toBeCloseTo(4407, 2);
  });
});

describe("renderPdfBackground", () => {
  it("rasterizes a page to a PNG data URI with the ink-space page size", async () => {
    const bg = await renderPdfBackground(await pdfWithBox(300, 400, [30, 300, 60, 80]), 1);
    expect(bg).toMatchObject({ width: (300 * 226) / 72, height: (400 * 226) / 72 });
    expect(bg?.href.startsWith("data:image/png;base64,")).toBe(true);
  });

  it("renders the same pixels as before and cleans the pdf.js page up afterwards", async () => {
    const bytes = await pdfWithBox(300, 400, [50, 50, 100, 100]);
    const doc = await getDocumentProxy(new Uint8Array(bytes));
    try {
      const page = await doc.getPage(1);
      const cleanup = vi.spyOn(page, "cleanup");
      const bg = await rasterizePdfPage(doc, 1);
      // 1200 px high: scale 3
      const reference = await renderPageAsImage(doc, 1, {
        canvasImport: () => import("@napi-rs/canvas"),
        scale: 1200 / 400,
      });
      expect(bg?.href).toBe(`data:image/png;base64,${Buffer.from(reference).toString("base64")}`);
      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally {
      await doc.loadingTask.destroy();
    }
  });

  it("cleans the page up when the render fails", async () => {
    const doc = await getDocumentProxy(new Uint8Array(await pdfWithBox(300, 400, [0, 0, 10, 10])));
    try {
      const page = await doc.getPage(1);
      const cleanup = vi.spyOn(page, "cleanup");
      vi.spyOn(page, "render").mockImplementation(() => {
        throw new Error("render failed");
      });
      await expect(rasterizePdfPage(doc, 1)).rejects.toThrow("render failed");
      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally {
      await doc.loadingTask.destroy();
    }
  });

  it("caps the raster width for very wide pages", async () => {
    const bg = await renderPdfBackground(await pdfWithBox(2000, 100, [0, 0, 10, 10]), 1);
    expect(bg?.href.startsWith("data:image/png;base64,")).toBe(true);
    const png = Buffer.from(bg!.href.split(",")[1], "base64");
    expect(pngPixels(png).width).toBe(2400);
  });

  it("draws non-embedded standard fonts from pdfjs-dist standard_fonts", async () => {
    // pdf.js reads each font through fs/promises.readFile; system fonts would mask a missing directory
    const fsp = process.getBuiltinModule("fs/promises");
    const read = vi.spyOn(fsp, "readFile");
    const doc = await PDFDocument.create();
    const page = doc.addPage([300, 200]);
    page.drawText("HHHH", { x: 20, y: 50, size: 100, font: await doc.embedFont(StandardFonts.Helvetica) });
    const bg = await renderPdfBackground(await doc.save(), 1);
    const img = pngPixels(Buffer.from(bg!.href.split(",")[1], "base64"));
    expect(img.dark(150, 500, 600, 880)).toBeGreaterThan(5000);
    const loaded = read.mock.calls.filter(
      ([path], i) =>
        String(path).endsWith("standard_fonts/LiberationSans-Regular.ttf") &&
        read.mock.settledResults[i].type === "fulfilled",
    );
    expect(loaded).toHaveLength(1);
  });

  it("returns null past the last page", async () => {
    expect(await renderPdfBackground(await pdfWithBox(300, 400, [0, 0, 1, 1]), 2)).toBeNull();
  });

  it("throws a RemarkableError for a file that is not a PDF", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = await renderPdfBackground(new TextEncoder().encode("nope"), 1).catch((e) => e);
    expect(warn).toHaveBeenCalledWith("render_page: pdf render failed", "InvalidPDFException: Invalid PDF structure.");
    expect(err).toBeInstanceOf(RemarkableError);
    expect(err).toMatchObject({ code: "unavailable", message: "pdf render failed" });
  });
});

describe("renderPage on PDF documents", () => {
  it("draws a 3:4 page under the ink at the 226/72 scale", async () => {
    // box: 20..100pt from the top-left of a 300x400 page => 60..300 px at 3 px/pt
    const pdf = await pdfWithBox(300, 400, [30, 300, 60, 80]);
    // pt (200, 300) from the top-left => ink x 200*226/72 - 470.83 = 156.94, y 941.67; device x = ink + 702
    seedDoc({
      pdf,
      pages: [{ id: P1, redir: 0 }],
      rm: { [P1]: stroke(2, [838.94, 941.67], [878.94, 941.67]) },
    });
    const { png, text } = await renderPage(DOC, 1);
    expect(text).toBe("Journal page 1");
    const img = pngPixels(png);
    expect([img.width, img.height]).toEqual([900, 1200]);
    // PDF box: x 90..270, y 60..300 (all dark)
    expect(img.dark(100, 70, 260, 290)).toBe(160 * 220);
    expect(img.dark(280, 0, 900, 600)).toBe(0);
    // ink lands at px (600, 900)
    expect(img.dark(570, 885, 630, 915)).toBeGreaterThan(30);
    expect(img.dark(0, 600, 540, 1200)).toBe(0);
    expect(img.dark(660, 600, 900, 1200)).toBe(0);
  }, 20000);

  it("draws a 4:3 page under the ink at the 226/72 scale", async () => {
    // 400x300 page => 1600x1200 px at 4 px/pt; box at pdf y 220..280 => px y 80..320
    const pdf = await pdfWithBox(400, 300, [20, 220, 40, 60]);
    // pt (320, 150) from the top-left => ink x 320*226/72 - 627.78 = 376.67, y 470.83
    seedDoc({
      pdf,
      pages: [{ id: P1, redir: 0 }],
      rm: { [P1]: stroke(2, [1058.67, 470.83], [1098.67, 470.83]) },
    });
    const img = pngPixels((await renderPage(DOC, 1)).png);
    expect([img.width, img.height]).toEqual([1600, 1200]);
    expect(img.dark(85, 90, 235, 310)).toBe(150 * 220);
    // ink lands at px (1280, 600)
    expect(img.dark(1230, 580, 1330, 620)).toBeGreaterThan(30);
    expect(img.dark(300, 0, 1200, 1200)).toBe(0);
    expect(img.dark(1340, 0, 1600, 1200)).toBe(0);
  }, 20000);

  it("composites ink on top of the PDF", async () => {
    const pdf = await pdfWithBox(300, 400, [30, 300, 60, 80]);
    seedDoc({ pdf, pages: [{ id: P1, redir: 0 }] });
    const before = pngPixels((await renderPage(DOC, 1)).png).dark(90, 60, 270, 300);
    resetRemarkableClient();
    // an eraser (white) stroke across the box, device (400..500, 188) => px (about 150..250, 180)
    seedDoc({ pdf, pages: [{ id: P1, redir: 0 }], rm: { [P1]: stroke(6, [400, 188], [500, 188]) } });
    const after = pngPixels((await renderPage(DOC, 1)).png).dark(90, 60, 270, 300);
    expect(before).toBe(180 * 240);
    expect(after).toBeLessThan(before);
  }, 20000);

  it("maps pages through redir and leaves inserted or missing pages as ink on white", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([300, 400]);
    const second = doc.addPage([300, 400]);
    second.drawRectangle({ x: 30, y: 300, width: 60, height: 80, color: rgb(0, 0, 0) });
    seedDoc({
      pdf: await doc.save(),
      pages: [{ id: P1, redir: 1 }, { id: P2 }, { id: P3, redir: 9 }],
    });
    const dark = async (n: number) => pngPixels((await renderPage(DOC, n)).png).dark(90, 60, 270, 300);
    expect(await dark(1)).toBe(180 * 240);
    expect(await dark(2)).toBe(0);
    expect(await dark(3)).toBe(0);
  }, 30000);

  it("renders a PDF never opened on the device (no page ids) as PDF page n", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([300, 400]);
    const second = doc.addPage([300, 400]);
    second.drawRectangle({ x: 30, y: 300, width: 60, height: 80, color: rgb(0, 0, 0) });
    const bytes = await doc.save();
    const seedUnopened = (content: object) =>
      fakeCloud([
        {
          id: DOC,
          meta: { visibleName: "Journal", type: "DocumentType", parent: "", lastModified: "1700000000000" },
          files: { [`${DOC}.content`]: JSON.stringify(content), [`${DOC}.pdf`]: bytes },
        },
      ]);
    // content.pageCount may be missing or stale (append grows it past the PDF): the PDF decides
    for (const content of [{ fileType: "pdf" }, { fileType: "pdf", pageCount: 5 }]) {
      resetRemarkableClient();
      seedUnopened(content);
      const dark = async (n: number) => pngPixels((await renderPage(DOC, n)).png).dark(90, 60, 270, 300);
      expect(await dark(1)).toBe(0);
      expect(await dark(2)).toBe(180 * 240);
      await expect(renderPage(DOC, 3)).rejects.toMatchObject({ code: "invalid_input", message: "invalid page" });
    }
  }, 30000);

  it("fails with unavailable when a PDF without page ids cannot be parsed", async () => {
    fakeCloud([
      {
        id: DOC,
        meta: { visibleName: "Journal", type: "DocumentType", parent: "", lastModified: "1700000000000" },
        files: {
          [`${DOC}.content`]: JSON.stringify({ fileType: "pdf" }),
          [`${DOC}.pdf`]: new TextEncoder().encode("not a pdf"),
        },
      },
    ]);
    await expect(renderPage(DOC, 1)).rejects.toMatchObject({ code: "unavailable" });
  });

  it("rethrows the cloud error when a PDF without page ids cannot be downloaded", async () => {
    const { fetchMock } = fakeCloud([
      {
        id: DOC,
        meta: { visibleName: "Journal", type: "DocumentType", parent: "", lastModified: "1700000000000" },
        files: {
          [`${DOC}.content`]: JSON.stringify({ fileType: "pdf" }),
          [`${DOC}.pdf`]: new TextEncoder().encode("%PDF"),
        },
      },
    ]);
    const cloud = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const name = new Headers(init?.headers).get("rm-filename") ?? "";
      return name.endsWith(".pdf") ? new Response("", { status: 404 }) : cloud(input, init);
    });
    await expect(renderPage(DOC, 1)).rejects.toMatchObject({ code: "unavailable", status: 404 });
  });

  it("fails with a RemarkableError when the source PDF cannot be rendered", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    seedDoc({ pdf: new TextEncoder().encode("not a pdf"), pages: [{ id: P1, redir: 0 }] });
    await expect(renderPage(DOC, 1)).rejects.toMatchObject({
      code: "unavailable",
      message: "pdf render failed",
    });
  });

  it("caps the PNG width for very wide pages", async () => {
    seedDoc({ pdf: await pdfWithBox(2000, 100, [0, 0, 10, 10]), pages: [{ id: P1, redir: 0 }] });
    const img = pngPixels((await renderPage(DOC, 1)).png);
    expect(img.width).toBeLessThanOrEqual(2400);
    expect(img.height).toBeLessThan(1200);
  }, 20000);

  it("shows ink outside the PDF page", async () => {
    // 400x300 pt page is 942 ink units tall; this stroke sits at y = 1500 below it
    seedDoc({
      pdf: await pdfWithBox(400, 300, [0, 0, 0, 0]),
      pages: [{ id: P1, redir: 0 }],
      rm: { [P1]: stroke(2, [702, 1500], [802, 1500]) },
    });
    const img = pngPixels((await renderPage(DOC, 1)).png);
    expect(img.height).toBe(1200);
    expect(img.dark(0, 1000, img.width, 1200)).toBeGreaterThan(30);
    // canvas is 1256 x 1501.25 ink units (ballpoint width 2.5): the page area stays white and keeps its width
    expect(img.width).toBe(Math.round((1256 / 1501.25) * 1200));
    expect(img.dark(0, 0, img.width, 900)).toBe(0);
  }, 20000);

  it("clips a far-out ink point instead of collapsing the page", async () => {
    seedDoc({
      pdf: await pdfWithBox(400, 300, [0, 0, 0, 0]),
      pages: [{ id: P1, redir: 0 }],
      rm: { [P1]: stroke(2, [1e7, 100], [1e7 + 50, 100]) },
    });
    const img = pngPixels((await renderPage(DOC, 1)).png);
    expect(img.width).toBeGreaterThanOrEqual(900);
    expect(img.dark(0, 0, img.width, img.height)).toBe(0);
  }, 20000);

  it("logs and rethrows an unexpected render failure as unavailable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    seedDoc({ pages: [{ id: P1 }], rm: { [P1]: stroke(2, [0, 0], [10, 10]) } });
    const png = await import("@/lib/rm/png");
    const svg = vi.spyOn(png, "svgToPng");
    svg.mockRejectedValueOnce(new Error("Target size is zero"));
    await expect(renderPage(DOC, 1)).rejects.toMatchObject({ code: "unavailable", message: "render failed" });
    expect(warn).toHaveBeenCalledWith("render_page: render failed", "Error: Target size is zero");
    svg.mockRejectedValueOnce("odd");
    await expect(renderPage(DOC, 1)).rejects.toMatchObject({ message: "render failed" });
    expect(warn).toHaveBeenCalledWith("render_page: render failed", "unknown");
  }, 20000);

  it("keeps EPUB ink-only with its text note and does not download the book", async () => {
    const cloud = seedDoc({
      fileType: "epub",
      pdf: new TextEncoder().encode("epub bytes"),
      pages: [{ id: P1, redir: 0 }],
    });
    const { png, text } = await renderPage(DOC, 1);
    expect(text).toBe("Journal page 1. Book text is not included.");
    expect(pngPixels(png).width).toBe(900);
    const epub = [...cloud.blobs.entries()].find(([, b]) => b.toString() === "epub bytes")![0];
    expect(cloud.requests.some((r) => r.url.endsWith(`/${epub}`))).toBe(false);
  });
});
