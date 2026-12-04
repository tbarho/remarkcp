import { describe, expect, it } from "vitest";
import {
  createPostgresStore,
  hashRmBytes,
  ingestPage,
  persistVersion,
  addOcrLayers,
} from "@/lib/page-index";
import { writeRm } from "./rm-write";

const hasVercelPostgres = process.env.POSTGRES_URL?.includes("neon.tech") ?? false;

describe.skipIf(!hasVercelPostgres)("createPostgresStore with real Postgres", () => {
  it("creates store when DATABASE_URL is set", () => {
    const store = createPostgresStore();
    expect(store).not.toBeNull();
  });

  it("stores and retrieves a version", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const buf = writeRm({ paragraphs: [{ text: "Postgres test" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    const result = await ingestPage(buf, assetId, "nb-test", store);

    await persistVersion(result, store);

    const hasIt = await store.hasVersion(assetId, result.version.sha256);
    expect(hasIt).toBe(true);
  });

  it("does not throw on duplicate insert", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const buf = writeRm({ paragraphs: [{ text: "Duplicate test" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    const result = await ingestPage(buf, assetId, "nb-test", store);

    await persistVersion(result, store);
    await persistVersion(result, store);

    const hasIt = await store.hasVersion(assetId, result.version.sha256);
    expect(hasIt).toBe(true);
  });

  it("keeps old versions", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const buf1 = writeRm({ paragraphs: [{ text: "V1" }] });
    const buf2 = writeRm({ paragraphs: [{ text: "V2" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;

    const result1 = await ingestPage(buf1, assetId, "nb-test", store);
    await persistVersion(result1, store);

    const result2 = await ingestPage(buf2, assetId, "nb-test", store);
    await persistVersion(result2, store);

    const has1 = await store.hasVersion(assetId, hashRmBytes(buf1));
    const has2 = await store.hasVersion(assetId, hashRmBytes(buf2));
    expect(has1).toBe(true);
    expect(has2).toBe(true);
  });

  it("stores notebook id correctly", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const buf = writeRm({ paragraphs: [{ text: "Notebook test" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    const result = await ingestPage(buf, assetId, "nb-456", store);
    await persistVersion(result, store);

    const hits = await store.searchText("notebook", 10);
    const match = hits.find((h) => h.assetId === assetId);
    expect(match?.notebookId).toBe("nb-456");
  });

  it("does not store restricted pages in search", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const buf = writeRm({ paragraphs: [{ text: "password: leaked" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    const result = await ingestPage(buf, assetId, "nb-test", store);
    await persistVersion(result, store);

    const hits = await store.searchText("leaked", 100);
    const match = hits.find((h) => h.assetId === assetId);
    expect(match).toBeUndefined();
  });

  it("hides pages from search without deleting", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const buf = writeRm({ paragraphs: [{ text: "Hidden page" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    const result = await ingestPage(buf, assetId, "nb-test", store);
    await persistVersion(result, store);

    let hits = await store.searchText("hidden", 100);
    expect(hits.some((h) => h.assetId === assetId)).toBe(true);

    await store.hideAsset(assetId);

    hits = await store.searchText("hidden", 100);
    expect(hits.some((h) => h.assetId === assetId)).toBe(false);

    const hasIt = await store.hasVersion(assetId, result.version.sha256);
    expect(hasIt).toBe(true);
  });

  it("handles OCR-restricted path", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const buf = writeRm({ paragraphs: [{ text: "Clean text" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    const result = await ingestPage(buf, assetId, "nb-test", store);
    const withOcr = await addOcrLayers(result, async () => ({
      ocr: "api_key=sk-secretkey12345678901234567890123456789012",
    }));
    await persistVersion(withOcr, store);

    const hits = await store.searchText("secretkey", 100);
    const match = hits.find((h) => h.assetId === assetId);
    expect(match).toBeUndefined();
  });
});
