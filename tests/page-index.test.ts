import { describe, expect, it } from "vitest";
import { hashRmBytes } from "@/lib/page-index";
import { preparePage, withOcr } from "@/lib/page-index/prepare";
import { parseRm, strokesToSvg } from "@/lib/rm";
import { svgToPng } from "@/lib/rm/png";
import { writeLine, writeRm } from "./rm-write";

describe("preparePage", () => {
  it("renders a PNG and keeps typed text as the native layer", async () => {
    const page = await preparePage(writeRm({ paragraphs: [{ text: "Agenda" }] }));
    expect(page?.layers).toEqual([{ provenance: "native", text: "Agenda" }]);
    expect(Buffer.from(page!.pngBytes.subarray(1, 4)).toString()).toBe("PNG");
  });

  it("renders ink only: typed text is the native layer, not drawn into the PNG", async () => {
    const line = writeLine({ tool: 2, color: 0, points: [{ x: 0, y: 100 }, { x: 90, y: 100 }] });
    const bytes = writeRm({ paragraphs: [{ text: "Agenda" }], extra: [line] });
    const parsed = parseRm(bytes);
    expect(parsed.rootText).not.toBeNull();
    const page = await preparePage(bytes);
    expect(Buffer.from(page!.pngBytes)).toEqual(Buffer.from(await svgToPng(strokesToSvg(parsed.strokes))));
  });

  it("adds no native layer for a handwriting-only page", async () => {
    const page = await preparePage(
      writeRm({ extra: [writeLine({ tool: 2, color: 0, points: [{ x: 0, y: 0 }, { x: 9, y: 9 }] })] }),
    );
    expect(page?.layers).toEqual([]);
    expect(page?.pngBytes.length).toBeGreaterThan(0);
  });

  it("returns null for typed credentials", async () => {
    for (const text of ["password: secret123", "password is secret123", "PIN: 1234", "Bearer abc123def456"]) {
      expect(await preparePage(writeRm({ paragraphs: [{ text }] })), text).toBeNull();
    }
  });
});

describe("withOcr", () => {
  const native = [{ provenance: "native" as const, text: "Agenda" }];

  it("appends ocr and a non-empty summary", () => {
    expect(withOcr(native, { ocr: "buy milk", summary: "list" })).toEqual([
      ...native,
      { provenance: "ocr", text: "buy milk" },
      { provenance: "vision_summary", text: "list" },
    ]);
    expect(withOcr([], { ocr: "", summary: " " })).toEqual([{ provenance: "ocr", text: "" }]);
    expect(withOcr([], { ocr: "x" })).toEqual([{ provenance: "ocr", text: "x" }]);
  });

  it("returns null when ocr, summary or native plus ocr together hold a credential", () => {
    expect(withOcr(native, { ocr: "PIN: 4821" })).toBeNull();
    expect(withOcr(native, { ocr: "notes", summary: "AKIAIOSFODNN7EXAMPLE" })).toBeNull();
    expect(withOcr([{ provenance: "native", text: "wifi password" }], { ocr: ": hunter22" })).toBeNull();
  });
});

describe("hashRmBytes", () => {
  it("returns the SHA-256 hex digest", () => {
    expect(hashRmBytes(new TextEncoder().encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
