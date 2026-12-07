import { PDFDocument, rgb } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemarkableError, renderPage, resetRemarkableClient } from "@/lib/remarkable";
import { inkPageSize, renderPdfBackground } from "@/lib/remarkable/pdf-render";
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
  it("fills the frame for 3:4, fits height when wider, width when taller", () => {
    expect(inkPageSize(300, 400)).toEqual({ width: 1404, height: 1872 });
    const wide = inkPageSize(400, 300);
    expect(wide.height).toBeCloseTo(1872);
    expect(wide.width).toBeCloseTo(2496);
    const tall = inkPageSize(300, 600);
    expect(tall.width).toBeCloseTo(1404);
    expect(tall.height).toBeCloseTo(2808);
  });
});

describe("renderPdfBackground", () => {
  it("rasterizes a page to a PNG data URI with the ink-space page size", async () => {
    const bg = await renderPdfBackground(await pdfWithBox(300, 400, [30, 300, 60, 80]), 1);
    expect(bg).toMatchObject({ width: 1404, height: 1872 });
    expect(bg?.href.startsWith("data:image/png;base64,")).toBe(true);
  });

  it("caps the raster width for very wide pages", async () => {
    const bg = await renderPdfBackground(await pdfWithBox(2000, 100, [0, 0, 10, 10]), 1);
    expect(bg?.href.startsWith("data:image/png;base64,")).toBe(true);
    const png = Buffer.from(bg!.href.split(",")[1], "base64");
    expect(pngPixels(png).width).toBe(2400);
  });

  it("returns null past the last page", async () => {
    expect(await renderPdfBackground(await pdfWithBox(300, 400, [0, 0, 1, 1]), 2)).toBeNull();
  });

  it("throws a RemarkableError for a file that is not a PDF", async () => {
    const err = await renderPdfBackground(new TextEncoder().encode("nope"), 1).catch((e) => e);
    expect(err).toBeInstanceOf(RemarkableError);
    expect(err).toMatchObject({ code: "unavailable", message: "pdf render failed" });
  });
});

describe("renderPage on PDF documents", () => {
  it("draws a 3:4 page under the ink", async () => {
    // box: 20..100pt from the top-left of a 300x400 page => 60..300 px at 3 px/pt
    const pdf = await pdfWithBox(300, 400, [30, 300, 60, 80]);
    seedDoc({
      pdf,
      pages: [{ id: P1, redir: 0 }],
      rm: { [P1]: stroke(2, [1000, 1500], [1200, 1700]) },
    });
    const { png, text } = await renderPage(DOC, 1);
    expect(text).toBe("Journal page 1");
    const img = pngPixels(png);
    expect([img.width, img.height]).toEqual([900, 1200]);
    // PDF box: x 90..270, y 60..300 (all dark)
    expect(img.dark(100, 70, 260, 290)).toBe(160 * 220);
    expect(img.dark(280, 0, 900, 600)).toBe(0);
    // ink diagonal at about (641..769, 961..1089)
    expect(img.dark(630, 950, 780, 1100)).toBeGreaterThan(50);
    expect(img.dark(0, 600, 600, 1200)).toBe(0);
  }, 20000);

  it("keeps ink that lies left of the 1404 frame on a wide page", async () => {
    // 400x300 page => 2496x1872 ink units, 1600x1200 px; box at pdf y 220..280 => px y 80..320
    const pdf = await pdfWithBox(400, 300, [20, 220, 40, 60]);
    // device x -398..-298 is ink x -1100..-1000 (left of -702), px x about 95..159
    seedDoc({ pdf, pages: [{ id: P1, redir: 0 }], rm: { [P1]: stroke(2, [-398, 1500], [-298, 1600]) } });
    const img = pngPixels((await renderPage(DOC, 1)).png);
    expect([img.width, img.height]).toEqual([1600, 1200]);
    expect(img.dark(85, 90, 235, 310)).toBe(150 * 220);
    expect(img.dark(85, 950, 175, 1040)).toBeGreaterThan(30);
    expect(img.dark(300, 0, 1600, 1200)).toBe(0);
  }, 20000);

  it("composites ink on top of the PDF", async () => {
    const pdf = await pdfWithBox(300, 400, [30, 300, 60, 80]);
    seedDoc({ pdf, pages: [{ id: P1, redir: 0 }] });
    const before = pngPixels((await renderPage(DOC, 1)).png).dark(90, 60, 270, 300);
    resetRemarkableClient();
    // an eraser (white) stroke across the box, device (140..260, 120..120) => px y about 77
    seedDoc({ pdf, pages: [{ id: P1, redir: 0 }], rm: { [P1]: stroke(6, [160, 150], [250, 150]) } });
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

  it("fails with a RemarkableError when the source PDF cannot be rendered", async () => {
    seedDoc({ pdf: new TextEncoder().encode("not a pdf"), pages: [{ id: P1, redir: 0 }] });
    await expect(renderPage(DOC, 1)).rejects.toMatchObject({
      code: "unavailable",
      message: "pdf render failed",
    });
  });

  it("keeps EPUB ink-only with its text note and does not download the book", async () => {
    const cloud = seedDoc({
      fileType: "epub",
      pdf: new TextEncoder().encode("epub bytes"),
      pages: [{ id: P1, redir: 0 }],
    });
    const { png, text } = await renderPage(DOC, 1);
    expect(text).toBe("Journal page 1. PDF background is not included.");
    expect(pngPixels(png).width).toBe(900);
    const epub = [...cloud.blobs.entries()].find(([, b]) => b.toString() === "epub bytes")![0];
    expect(cloud.requests.some((r) => r.url.endsWith(`/${epub}`))).toBe(false);
  });
});
