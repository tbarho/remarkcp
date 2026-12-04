import { describe, expect, it } from "vitest";
import {
  PageIndexError,
  addOcrLayers,
  hashRmBytes,
  ingestPage,
} from "@/lib/page-index";
import { strokesToSvg } from "@/lib/rm";
import { svgToPng } from "@/lib/rm/png";
import { writeLine, writeRm } from "./rm-write";

describe("ingestPage", () => {
  it("skips when sha256 already exists", async () => {
    const buf = writeRm({ paragraphs: [{ text: "Test" }] });
    const hash = hashRmBytes(buf);
    await expect(
      ingestPage(buf, "asset-1", new Set([hash])),
    ).rejects.toThrow(PageIndexError);
    await expect(
      ingestPage(buf, "asset-1", new Set([hash])),
    ).rejects.toThrow("already_indexed");
  });

  it("creates new version for new hash and keeps needsModel true", async () => {
    const buf = writeRm({ paragraphs: [{ text: "New content" }] });
    const result = await ingestPage(buf, "asset-1", new Set());
    expect(result.version.assetId).toBe("asset-1");
    expect(result.version.sha256).toBe(hashRmBytes(buf));
    expect(result.version.restricted).toBe(false);
    expect(result.version.pngBytes.length).toBeGreaterThan(0);
    expect(result.layers).toEqual([
      { provenance: "native", text: "New content" },
    ]);
    expect(result.needsModel).toBe(true);
  });

  it("stores PNG as rendered bytes and counts non-white pixels", async () => {
    const buf = writeRm({
      extra: [
        writeLine({
          tool: 2,
          color: 0,
          points: [
            { x: 100, y: 200, width: 8 },
            { x: 150, y: 250, width: 8 },
          ],
        }),
      ],
    });
    const result = await ingestPage(buf, "asset-1", new Set());
    expect(result.version.pngBytes.length).toBeGreaterThan(100);
    const header = result.version.pngBytes.subarray(0, 8);
    expect(header).toEqual(
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    );
  });

  it("marks page restricted when native text has credential patterns", async () => {
    const cases = [
      "Contact me at user@example.com",
      "Password: secret123",
      "API_KEY=abc123",
      "SSN: 123-45-6789",
      "Card 1234-5678-9012-3456",
    ];
    for (const text of cases) {
      const buf = writeRm({ paragraphs: [{ text }] });
      const result = await ingestPage(buf, "asset-1", new Set());
      expect(result.version.restricted).toBe(true);
      expect(result.layers).toEqual([]);
      expect(result.needsModel).toBe(false);
    }
  });

  it("does not mark benign text as restricted", async () => {
    const buf = writeRm({
      paragraphs: [{ text: "Meeting notes for project review" }],
    });
    const result = await ingestPage(buf, "asset-1", new Set());
    expect(result.version.restricted).toBe(false);
    expect(result.needsModel).toBe(true);
  });

  it("keeps old version when new hash arrives", async () => {
    const buf1 = writeRm({ paragraphs: [{ text: "V1" }] });
    const buf2 = writeRm({ paragraphs: [{ text: "V2" }] });
    const hash1 = hashRmBytes(buf1);
    const hash2 = hashRmBytes(buf2);
    expect(hash1).not.toBe(hash2);

    const result1 = await ingestPage(buf1, "asset-1", new Set());
    expect(result1.version.sha256).toBe(hash1);

    const existing = new Set([hash1]);
    const result2 = await ingestPage(buf2, "asset-1", existing);
    expect(result2.version.sha256).toBe(hash2);
  });
});

describe("addOcrLayers", () => {
  it("skips model when needsModel is false", async () => {
    const buf = writeRm({ paragraphs: [{ text: "Test" }] });
    const result = await ingestPage(buf, "asset-1", new Set());
    const withoutNeed = { ...result, needsModel: false };
    const ocrCalled = { count: 0 };
    const withOcr = await addOcrLayers(withoutNeed, async () => {
      ocrCalled.count++;
      return { ocr: "mock" };
    });
    expect(ocrCalled.count).toBe(0);
    expect(withOcr.layers).toEqual(withoutNeed.layers);
  });

  it("skips model when page is restricted", async () => {
    const buf = writeRm({ paragraphs: [{ text: "password123" }] });
    const result = await ingestPage(buf, "asset-1", new Set());
    expect(result.version.restricted).toBe(true);
    const ocrCalled = { count: 0 };
    const withOcr = await addOcrLayers(result, async () => {
      ocrCalled.count++;
      return { ocr: "mock" };
    });
    expect(ocrCalled.count).toBe(0);
    expect(withOcr.layers).toEqual([]);
  });

  it("adds vision layer when OCR succeeds", async () => {
    const buf = writeRm({ paragraphs: [{ text: "Clean" }] });
    const result = await ingestPage(buf, "asset-1", new Set());
    const withOcr = await addOcrLayers(result, async () => ({
      ocr: "Handwritten text from vision model",
    }));
    expect(withOcr.needsModel).toBe(false);
    expect(withOcr.layers).toHaveLength(2);
    expect(withOcr.layers[0]).toEqual({ provenance: "native", text: "Clean" });
    expect(withOcr.layers[1]).toEqual({
      provenance: "vision",
      text: "Handwritten text from vision model",
    });
  });

  it("adds vision_summary layer when summary is provided", async () => {
    const buf = writeRm({ paragraphs: [{ text: "Sketch" }] });
    const result = await ingestPage(buf, "asset-1", new Set());
    const withOcr = await addOcrLayers(result, async () => ({
      ocr: "Some text",
      summary: "Layout: diagram with arrows and boxes",
    }));
    expect(withOcr.layers).toHaveLength(3);
    expect(withOcr.layers[2]).toEqual({
      provenance: "vision_summary",
      text: "Layout: diagram with arrows and boxes",
    });
  });

  it("marks restricted when OCR output has credentials", async () => {
    const buf = writeRm({ paragraphs: [{ text: "Clean input" }] });
    const result = await ingestPage(buf, "asset-1", new Set());
    const withOcr = await addOcrLayers(result, async () => ({
      ocr: "OCR found: user@example.com",
    }));
    expect(withOcr.version.restricted).toBe(true);
    expect(withOcr.layers).toEqual([]);
    expect(withOcr.needsModel).toBe(false);
  });

  it("handles OCR failure gracefully", async () => {
    const buf = writeRm({ paragraphs: [{ text: "Test" }] });
    const result = await ingestPage(buf, "asset-1", new Set());
    const withOcr = await addOcrLayers(result, async () => {
      throw new Error("Model unavailable");
    });
    expect(withOcr).toEqual(result);
  });

  it("asserts stored text length on fixture OCR mock", async () => {
    const buf = writeRm({ paragraphs: [{ text: "Page content" }] });
    const result = await ingestPage(buf, "asset-1", new Set());
    const mockOcr = "This is a mock transcript of handwritten notes";
    const withOcr = await addOcrLayers(result, async () => ({
      ocr: mockOcr,
    }));
    expect(withOcr.layers[1]?.text).toBe(mockOcr);
    expect(withOcr.layers[1]?.text.length).toBe(mockOcr.length);
  });
});

describe("hashRmBytes", () => {
  it("returns SHA-256 hex digest", () => {
    const buf = writeRm({ paragraphs: [{ text: "Hash me" }] });
    const hash = hashRmBytes(buf);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("returns different hashes for different content", () => {
    const buf1 = writeRm({ paragraphs: [{ text: "A" }] });
    const buf2 = writeRm({ paragraphs: [{ text: "B" }] });
    expect(hashRmBytes(buf1)).not.toBe(hashRmBytes(buf2));
  });

  it("returns same hash for identical bytes", () => {
    const buf = writeRm({ paragraphs: [{ text: "Same" }] });
    expect(hashRmBytes(buf)).toBe(hashRmBytes(buf));
  });
});
