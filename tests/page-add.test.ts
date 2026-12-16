import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRemarkableClient } from "@/lib/remarkable";
import { addImagePage } from "@/lib/remarkable/page-add";
import { renderPdfBackground } from "@/lib/remarkable/pdf-render";
import { MAX_PNG_BASE64 } from "@/lib/rm/image";
import { fakeCloud, type Seed } from "./fake-cloud";
import { DOC, OTHER, notebook } from "./device-page";
import { ihdrOnly, makePng, rect } from "./make-png";
import { pngPixels } from "./png-pixels";

const FOLDER = "10000000-0000-0000-0000-000000000000";
const folder: Seed = {
  id: FOLDER,
  meta: { visibleName: "Work", type: "CollectionType", parent: "", lastModified: "1700000000000", version: 3 },
  files: { [`${FOLDER}.content`]: "{}" },
};
const other: Seed = { id: OTHER, meta: { visibleName: "Other", type: "DocumentType" }, files: { [`${OTHER}.content`]: "{}" } };
const setup = () => fakeCloud([notebook(), other, folder]);
const refused = (message: string) => expect.objectContaining({ code: "invalid_input", message });

const png = (w = 200, h = 100) => makePng(w, h, rect(20, 20, 60, 30)).toString("base64");
const add = (extra: Partial<Parameters<typeof addImagePage>[0]> = {}) =>
  addImagePage({ id: DOC, png: png(), expectedPageCount: 2, ...extra });

// The new document's PDF, rendered: page size in points and dark pixel count.
async function render(cloud: ReturnType<typeof setup>, id: string) {
  const pdf = cloud.file(id, `${id}.pdf`);
  const bg = (await renderPdfBackground(new Uint8Array(pdf), 1))!;
  const pixels = pngPixels(Buffer.from(bg.href.split(",")[1], "base64"));
  return { pdf, dark: pixels.dark(0, 0, pixels.width, pixels.height), width: (bg.width * 72) / 226, height: (bg.height * 72) / 226 };
}

beforeEach(() => {
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  process.env.REMARKCP_STROKE_WRITE_IDS = DOC;
});

afterEach(() => {
  delete process.env.REMARKABLE_TOKEN;
  delete process.env.REMARKCP_STROKE_WRITE_IDS;
  resetRemarkableClient();
  vi.restoreAllMocks();
});

describe("add_image_page", () => {
  it("P1: creates a new PDF document in the root and changes nothing else", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-16T09:30:45Z"));
    const c = setup();
    const before = c.root();
    const notebookFiles = c.docFiles(DOC);
    let res;
    try {
      res = await add();
    } finally {
      vi.useRealTimers();
    }
    expect(res).toMatchObject({ title: "Image 2026-12-16 09:30", parent: "", imageWidth: 200, imageHeight: 100 });
    expect(res.pdfBytes).toBe(c.file(res.id, `${res.id}.pdf`).length);
    expect(res.pdfBytes).toBeLessThan(5000);
    const after = c.root();
    expect(after).toHaveLength(before.length + 1);
    // a root write rewrites the line type field, so lines compare by id, hash and size
    for (const row of before) expect(after.find((r) => r.id === row.id)).toMatchObject({ hash: row.hash, size: row.size });
    expect(c.docFiles(DOC)).toEqual(notebookFiles);
    expect(JSON.parse(c.file(res.id, `${res.id}.metadata`).toString())).toMatchObject({
      visibleName: "Image 2026-12-16 09:30",
      type: "DocumentType",
      parent: "",
    });
    expect(JSON.parse(c.file(res.id, `${res.id}.content`).toString())).toMatchObject({ fileType: "pdf" });
    const shown = await render(c, res.id);
    expect(shown.dark).toBeGreaterThan(0);
    expect(shown.width).toBeCloseTo(200, 0);
    expect(shown.height).toBeCloseTo(100, 0);
  });

  it("P2: scales a large image so its long side is 842 points, and takes a title and a folder", async () => {
    const c = setup();
    const res = await add({ png: png(1684, 2000), title: "Whiteboard", parent: FOLDER });
    expect(res).toMatchObject({ title: "Whiteboard", parent: FOLDER, imageWidth: 1684, imageHeight: 2000 });
    expect(JSON.parse(c.file(res.id, `${res.id}.metadata`).toString())).toMatchObject({ visibleName: "Whiteboard", parent: FOLDER });
    const shown = await render(c, res.id);
    expect(shown.height).toBeCloseTo(842, 0);
    expect(shown.width).toBeCloseTo(709, 0);
    expect(shown.dark).toBeGreaterThan(0);
  });

  it("P3: two calls make two documents, never overwriting", async () => {
    const c = setup();
    const a = await add();
    const b = await add();
    expect(a.id).not.toBe(b.id);
    expect(c.root().map((r) => r.id)).toEqual(expect.arrayContaining([DOC, OTHER, FOLDER, a.id, b.id]));
  });

  it("P4: refuses a notebook that is not allowlisted before any cloud call", async () => {
    const c = setup();
    await expect(add({ id: OTHER })).rejects.toThrow(refused("document not enabled for stroke writes"));
    expect(c.requests).toEqual([]);
  });

  it("P5: refuses a bad PNG before any cloud call", async () => {
    const c = setup();
    await expect(add({ png: "A".repeat(MAX_PNG_BASE64 + 4) })).rejects.toThrow(refused("png is larger than 3 MB"));
    await expect(add({ png: "abc" })).rejects.toThrow(refused("png is not base64"));
    await expect(add({ png: Buffer.from("hello world, not an image").toString("base64") })).rejects.toThrow(refused("not a PNG"));
    await expect(add({ png: ihdrOnly(4097, 10).toString("base64") })).rejects.toThrow(
      refused("image is larger than 4096 px on a side"),
    );
    await expect(add({ png: ihdrOnly(10, 10).toString("base64") })).rejects.toThrow(refused("unreadable PNG"));
    expect(c.requests).toEqual([]);
  });

  it("P6: a bad parent is refused and nothing is written", async () => {
    const c = setup();
    await expect(add({ parent: "99999999-0000-0000-0000-000000000000" })).rejects.toThrow(
      expect.objectContaining({ code: "invalid_input" }),
    );
    await expect(add({ parent: "trash" })).rejects.toThrow(refused("parent cannot be trash"));
    expect(c.puts().map((r) => r.headers.get("rm-filename"))).not.toContain("root.docSchema");
    expect(c.root().map((r) => r.id).sort()).toEqual([DOC, FOLDER, OTHER].sort());
  });
});
