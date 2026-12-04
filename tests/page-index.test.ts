import { describe, expect, it } from "vitest";
import {
  type PageStore,
  type TextLayer,
  PageIndexError,
  addOcrLayers,
  createPostgresStore,
  hashRmBytes,
  ingestPage,
  persistVersion,
} from "@/lib/page-index";
import { writeLine, writeRm } from "./rm-write";

function createFakeStore(): PageStore & {
  versions: Map<string, { assetId: string; sha256: string; restricted: boolean }>;
  layers: Map<string, TextLayer[]>;
  assets: Map<string, { hidden: boolean; notebookId: string }>;
} {
  const versions = new Map<
    string,
    { assetId: string; sha256: string; restricted: boolean }
  >();
  const layers = new Map<string, TextLayer[]>();
  const assets = new Map<string, { hidden: boolean; notebookId: string }>();

  return {
    versions,
    layers,
    assets,

    async hasVersion(assetId: string, sha256: string): Promise<boolean> {
      return Array.from(versions.values()).some(
        (v) => v.assetId === assetId && v.sha256 === sha256,
      );
    },

    async putAsset(assetId: string, notebookId: string): Promise<void> {
      const existing = assets.get(assetId);
      if (existing) {
        existing.notebookId = notebookId;
        existing.hidden = false;
      } else {
        assets.set(assetId, { hidden: false, notebookId });
      }
    },

    async putVersion(
      assetId: string,
      sha256: string,
      _pngBytes: Uint8Array | null,
      restricted: boolean,
    ): Promise<string> {
      const existing = Array.from(versions.entries()).find(
        ([, v]) => v.assetId === assetId && v.sha256 === sha256,
      );
      if (existing) {
        const [id, version] = existing;
        if (restricted && !version.restricted) {
          layers.delete(id);
          version.restricted = true;
        }
        return id;
      }
      const versionId = `v-${versions.size}`;
      if (versions.has(versionId)) {
        throw new Error(
          `Duplicate version insert attempt: ${assetId} ${sha256}`,
        );
      }
      versions.set(versionId, { assetId, sha256, restricted });
      return versionId;
    },

    async putLayers(versionId: string, newLayers: TextLayer[]): Promise<void> {
      const existing = layers.get(versionId) || [];
      const existingProvenances = new Set(existing.map((l) => l.provenance));
      const toAdd = newLayers.filter((l) => !existingProvenances.has(l.provenance));
      layers.set(versionId, [...existing, ...toAdd]);
    },

    async hideAsset(assetId: string): Promise<void> {
      const asset = assets.get(assetId);
      if (asset) asset.hidden = true;
    },

    async searchText(
      query: string,
      limit: number,
    ): Promise<
      Array<{
        assetId: string;
        notebookId: string;
        text: string;
        provenance: string;
      }>
    > {
      const results: Array<{
        assetId: string;
        notebookId: string;
        text: string;
        provenance: string;
      }> = [];

      const assetLatest = new Map<string, string>();
      for (const [versionId, version] of versions) {
        const asset = assets.get(version.assetId);
        if (!asset || asset.hidden || version.restricted) continue;

        if (
          !assetLatest.has(version.assetId) ||
          versionId > assetLatest.get(version.assetId)!
        ) {
          assetLatest.set(version.assetId, versionId);
        }
      }

      for (const [assetId, versionId] of assetLatest) {
        const asset = assets.get(assetId)!;
        const versionLayers = layers.get(versionId);
        if (!versionLayers) continue;

        const lowerQuery = query.toLowerCase();
        for (const layer of versionLayers) {
          if (layer.text.toLowerCase().includes(lowerQuery)) {
            results.push({
              assetId,
              notebookId: asset.notebookId,
              text: layer.text,
              provenance: layer.provenance,
            });
            if (results.length >= limit) return results;
            break;
          }
        }
      }

      return results;
    },
  };
}

describe("ingestPage", () => {
  it("skips when sha256 already exists", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Test" }] });
    const hash = hashRmBytes(buf);

    await store.putAsset("asset-1", "nb-1");
    await store.putVersion("asset-1", hash, new Uint8Array(), false);

    await expect(ingestPage(buf, "asset-1", "nb-1", store)).rejects.toThrow(
      PageIndexError,
    );
    await expect(ingestPage(buf, "asset-1", "nb-1", store)).rejects.toThrow(
      "already_indexed",
    );
  });

  it("creates new version for new hash and keeps needsModel true", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "New content" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);

    expect(result.version.assetId).toBe("asset-1");
    expect(result.version.sha256).toBe(hashRmBytes(buf));
    expect(result.version.restricted).toBe(false);
    expect(result.version.pngBytes).not.toBeNull();
    expect(result.version.pngBytes!.length).toBeGreaterThan(0);
    expect(result.layers).toEqual([
      { provenance: "native", text: "New content" },
    ]);
    expect(result.needsModel).toBe(true);
  });

  it("stores PNG as rendered bytes", async () => {
    const store = createFakeStore();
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
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
    expect(result.version.pngBytes).not.toBeNull();
    expect(result.version.pngBytes!.length).toBeGreaterThan(100);
    const header = result.version.pngBytes!.subarray(0, 8);
    expect(header).toEqual(
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    );
  });

  it("marks page restricted when native text has real credentials", async () => {
    const store = createFakeStore();
    const cases = [
      "Password: secret123",
      "api_key=sk-abc123def456ghi789jkl012mno345pqr678stu901",
      "token: bearer_abcdefghijklmnopqrstuvwxyz123456",
      "Card 1234567890123456",
      "SSN: 123-45-6789",
    ];
    for (const text of cases) {
      const buf = writeRm({ paragraphs: [{ text }] });
      const result = await ingestPage(buf, `asset-${text.length}`, "nb-1", store);
      expect(result.version.restricted).toBe(true);
      expect(result.version.nativeText).toBe("");
      expect(result.version.pngBytes).toBeNull();
      expect(result.layers).toEqual([]);
      expect(result.needsModel).toBe(false);
    }
  });

  it("does not mark benign text with password word or email as restricted", async () => {
    const store = createFakeStore();
    const cases = [
      "Meeting notes for project review",
      "Remember to change your password next week",
      "The word token appears in linguistics",
      "Contact me at user@example.com for details",
      "Email support@company.org with questions",
    ];
    for (const text of cases) {
      const buf = writeRm({ paragraphs: [{ text }] });
      const result = await ingestPage(buf, `asset-${text.length}`, "nb-1", store);
      expect(result.version.restricted).toBe(false);
      expect(result.needsModel).toBe(true);
    }
  });

  it("stores notebook id", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Content" }] });
    await ingestPage(buf, "asset-1", "nb-123", store);
    expect(store.assets.get("asset-1")?.notebookId).toBe("nb-123");
  });

  it("updates notebook id on conflict", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "V1" }] });
    await ingestPage(buf, "asset-1", "nb-old", store);
    expect(store.assets.get("asset-1")?.notebookId).toBe("nb-old");

    const buf2 = writeRm({ paragraphs: [{ text: "V2" }] });
    await ingestPage(buf2, "asset-1", "nb-new", store);
    expect(store.assets.get("asset-1")?.notebookId).toBe("nb-new");
  });

  it("keeps old version when new hash arrives", async () => {
    const store = createFakeStore();
    const buf1 = writeRm({ paragraphs: [{ text: "V1" }] });
    const buf2 = writeRm({ paragraphs: [{ text: "V2" }] });
    const hash1 = hashRmBytes(buf1);
    const hash2 = hashRmBytes(buf2);
    expect(hash1).not.toBe(hash2);

    const result1 = await ingestPage(buf1, "asset-1", "nb-1", store);
    await persistVersion(result1, store);
    expect(result1.version.sha256).toBe(hash1);

    const result2 = await ingestPage(buf2, "asset-1", "nb-1", store);
    await persistVersion(result2, store);
    expect(result2.version.sha256).toBe(hash2);

    expect(store.versions.size).toBe(2);
    const hashes = Array.from(store.versions.values()).map((v) => v.sha256);
    expect(hashes).toContain(hash1);
    expect(hashes).toContain(hash2);
  });
});

describe("addOcrLayers", () => {
  it("skips model when needsModel is false", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Test" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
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
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "password: secret" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
    expect(result.version.restricted).toBe(true);
    const ocrCalled = { count: 0 };
    const withOcr = await addOcrLayers(result, async () => {
      ocrCalled.count++;
      return { ocr: "mock" };
    });
    expect(ocrCalled.count).toBe(0);
    expect(withOcr.layers).toEqual([]);
  });

  it("adds ocr layer when OCR succeeds", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Clean" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
    const withOcr = await addOcrLayers(result, async () => ({
      ocr: "Handwritten text from vision model",
    }));
    expect(withOcr.needsModel).toBe(false);
    expect(withOcr.layers).toHaveLength(2);
    expect(withOcr.layers[0]).toEqual({ provenance: "native", text: "Clean" });
    expect(withOcr.layers[1]).toEqual({
      provenance: "ocr",
      text: "Handwritten text from vision model",
    });
  });

  it("adds vision_summary layer when summary is provided", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Sketch" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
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

  it("marks restricted when OCR output has credentials and clears PNG", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Clean input" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
    expect(result.version.pngBytes).not.toBeNull();

    const withOcr = await addOcrLayers(result, async () => ({
      ocr: "OCR found: api_key=sk-secret123456789012345678901234567890",
    }));
    expect(withOcr.version.restricted).toBe(true);
    expect(withOcr.version.nativeText).toBe("");
    expect(withOcr.version.pngBytes).toBeNull();
    expect(withOcr.layers).toEqual([]);
    expect(withOcr.needsModel).toBe(false);
  });

  it("marks restricted when vision_summary has credentials", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Clean input" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);

    const withOcr = await addOcrLayers(result, async () => ({
      ocr: "Clean OCR text",
      summary: "API key visible: token=sk-secret123456789012345678901234567890",
    }));
    expect(withOcr.version.restricted).toBe(true);
    expect(withOcr.version.pngBytes).toBeNull();
    expect(withOcr.layers).toEqual([]);
  });

  it("handles OCR failure gracefully and clears PNG", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Test" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
    expect(result.version.pngBytes).not.toBeNull();
    
    const withOcr = await addOcrLayers(result, async () => {
      throw new Error("Model unavailable");
    });
    expect(withOcr.version.pngBytes).toBeNull();
    expect(withOcr.needsModel).toBe(true);
    expect(withOcr.layers).toEqual(result.layers);
  });
});

describe("persistVersion", () => {
  it("does not persist credential text in restricted versions", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "password: secret" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
    await persistVersion(result, store);

    expect(store.versions.size).toBe(1);
    const version = Array.from(store.versions.values())[0];
    expect(version.restricted).toBe(true);
    expect(store.layers.size).toBe(0);
  });

  it("persists layers for non-restricted versions", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Safe content" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
    await persistVersion(result, store);

    expect(store.versions.size).toBe(1);
    expect(store.layers.size).toBe(1);
    const storedLayers = Array.from(store.layers.values())[0];
    expect(storedLayers).toEqual([
      { provenance: "native", text: "Safe content" },
    ]);
  });

  it("does not throw on second persist of same version", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Content" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);

    await persistVersion(result, store);
    expect(store.versions.size).toBe(1);
    expect(store.layers.size).toBe(1);
    const firstLayers = store.layers.get(Array.from(store.layers.keys())[0]);
    expect(firstLayers).toHaveLength(1);

    await persistVersion(result, store);
    expect(store.versions.size).toBe(1);
    expect(store.layers.size).toBe(1);
    const secondLayers = store.layers.get(Array.from(store.layers.keys())[0]);
    expect(secondLayers).toHaveLength(1);
  });

  it("handles OCR-restricted then persist path", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Clean" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
    const withOcr = await addOcrLayers(result, async () => ({
      ocr: "password: leaked",
    }));

    await persistVersion(withOcr, store);
    expect(store.versions.size).toBe(1);
    const version = Array.from(store.versions.values())[0];
    expect(version.restricted).toBe(true);
    expect(store.layers.size).toBe(0);
  });

  it("deletes layers when clean version becomes restricted", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Clean" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
    await persistVersion(result, store);

    expect(store.versions.size).toBe(1);
    expect(store.layers.size).toBe(1);

    const withOcr = await addOcrLayers(result, async () => ({
      ocr: "api_key=sk-secret123456789012345678901234567890",
    }));
    await persistVersion(withOcr, store);

    expect(store.versions.size).toBe(1);
    const version = Array.from(store.versions.values())[0];
    expect(version.restricted).toBe(true);
    expect(store.layers.size).toBe(0);
  });

  it("adds OCR layers after native persist", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Clean text" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
    await persistVersion(result, store);

    expect(store.versions.size).toBe(1);
    expect(store.layers.size).toBe(1);
    const versionId = Array.from(store.versions.keys())[0];
    expect(store.layers.get(versionId)).toHaveLength(1);
    expect(store.layers.get(versionId)?.[0].provenance).toBe("native");

    const withOcr = await addOcrLayers(result, async () => ({
      ocr: "OCR handwriting",
    }));
    await persistVersion(withOcr, store);

    expect(store.versions.size).toBe(1);
    expect(store.layers.size).toBe(1);
    expect(store.layers.get(versionId)).toHaveLength(2);
    expect(store.layers.get(versionId)?.[0].provenance).toBe("native");
    expect(store.layers.get(versionId)?.[1].provenance).toBe("ocr");
  });
});

describe("hideAsset", () => {
  it("hides page without deleting the row", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Content" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
    await persistVersion(result, store);

    expect(store.assets.get("asset-1")?.hidden).toBe(false);

    await store.hideAsset("asset-1");

    expect(store.assets.get("asset-1")?.hidden).toBe(true);
    expect(store.assets.has("asset-1")).toBe(true);
    expect(store.versions.size).toBe(1);
  });

  it("unhides page when ingested again after being hidden", async () => {
    const store = createFakeStore();
    const buf1 = writeRm({ paragraphs: [{ text: "V1" }] });
    const result1 = await ingestPage(buf1, "asset-1", "nb-1", store);
    await persistVersion(result1, store);

    await store.hideAsset("asset-1");
    expect(store.assets.get("asset-1")?.hidden).toBe(true);

    const buf2 = writeRm({ paragraphs: [{ text: "V2" }] });
    await ingestPage(buf2, "asset-1", "nb-1", store);
    expect(store.assets.get("asset-1")?.hidden).toBe(false);
  });

  it("unhides page when same unchanged bytes arrive", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Content" }] });
    const result1 = await ingestPage(buf, "asset-1", "nb-1", store);
    await persistVersion(result1, store);

    await store.hideAsset("asset-1");
    expect(store.assets.get("asset-1")?.hidden).toBe(true);

    try {
      await ingestPage(buf, "asset-1", "nb-1", store);
    } catch (err) {
      expect((err as PageIndexError).code).toBe("already_indexed");
    }
    expect(store.assets.get("asset-1")?.hidden).toBe(false);
  });
});

describe("searchText", () => {
  it("returns matching pages that are not hidden or restricted", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Meeting notes" }] });
    const result = await ingestPage(buf, "asset-1", "nb-123", store);
    await persistVersion(result, store);

    const hits = await store.searchText("meeting", 10);
    expect(hits).toHaveLength(1);
    expect(hits[0].assetId).toBe("asset-1");
    expect(hits[0].notebookId).toBe("nb-123");
    expect(hits[0].text).toBe("Meeting notes");
    expect(hits[0].provenance).toBe("native");
  });

  it("does not return hidden pages", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "Hidden content" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
    await persistVersion(result, store);
    await store.hideAsset("asset-1");

    const hits = await store.searchText("hidden", 10);
    expect(hits).toHaveLength(0);
  });

  it("does not return restricted pages", async () => {
    const store = createFakeStore();
    const buf = writeRm({ paragraphs: [{ text: "password: secret" }] });
    const result = await ingestPage(buf, "asset-1", "nb-1", store);
    await persistVersion(result, store);

    const hits = await store.searchText("secret", 10);
    expect(hits).toHaveLength(0);
  });

  it("returns latest version of each asset only", async () => {
    const store = createFakeStore();
    const buf1 = writeRm({ paragraphs: [{ text: "Version one" }] });
    const result1 = await ingestPage(buf1, "asset-1", "nb-1", store);
    await persistVersion(result1, store);

    const buf2 = writeRm({ paragraphs: [{ text: "Version two" }] });
    const result2 = await ingestPage(buf2, "asset-1", "nb-1", store);
    await persistVersion(result2, store);

    const hits = await store.searchText("version", 10);
    expect(hits).toHaveLength(1);
    expect(hits[0].text).toBe("Version two");
  });
});

describe("createPostgresStore", () => {
  it("returns null when DATABASE_URL is not set", () => {
    const original = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    expect(createPostgresStore()).toBeNull();
    if (original) process.env.DATABASE_URL = original;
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
