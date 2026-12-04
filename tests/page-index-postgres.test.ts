import { describe, expect, it } from "vitest";
import {
  createPostgresStore,
  hashRmBytes,
  ingestPage,
  persistVersion,
  addOcrLayers,
} from "@/lib/page-index";
import { writeRm } from "./rm-write";

// Only run against localhost to avoid writing to production
const databaseUrl = process.env.DATABASE_URL;
const isLocalhost = databaseUrl && (
  databaseUrl.includes("localhost") ||
  databaseUrl.includes("127.0.0.1") ||
  databaseUrl.includes("@localhost:")
);
const hasDatabase = Boolean(isLocalhost);

describe.skipIf(!hasDatabase)("createPostgresStore with real Postgres", () => {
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

  it("does not throw on duplicate insert and does not duplicate layers", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const buf = writeRm({ paragraphs: [{ text: "Duplicate test content" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    const result = await ingestPage(buf, assetId, "nb-test", store);

    await persistVersion(result, store);

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const postgres = (require("postgres") as { default: typeof import("postgres").default }).default;
    const checkSql = postgres(process.env.DATABASE_URL!);
    const before = await checkSql`
      SELECT COUNT(*) as count FROM page_text_layers
      WHERE version_id = (SELECT id FROM page_versions WHERE asset_id = ${assetId} LIMIT 1)
    `;
    const countBefore = Number(before[0]?.count ?? 0);

    await persistVersion(result, store);

    const after = await checkSql`
      SELECT COUNT(*) as count FROM page_text_layers
      WHERE version_id = (SELECT id FROM page_versions WHERE asset_id = ${assetId} LIMIT 1)
    `;
    const countAfter = Number(after[0]?.count ?? 0);
    expect(countAfter).toBe(countBefore);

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

  it("unhides page when ingested after being hidden", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const buf1 = writeRm({ paragraphs: [{ text: "First version unhide test" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    const result1 = await ingestPage(buf1, assetId, "nb-test", store);
    await persistVersion(result1, store);

    await store.hideAsset(assetId);
    let hits = await store.searchText("unhide", 100);
    expect(hits.some((h) => h.assetId === assetId)).toBe(false);

    const buf2 = writeRm({ paragraphs: [{ text: "Second version unhide test" }] });
    await ingestPage(buf2, assetId, "nb-test", store);

    hits = await store.searchText("unhide", 100);
    expect(hits.some((h) => h.assetId === assetId)).toBe(true);
  });

  it("unhides when same unchanged bytes arrive", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const buf = writeRm({ paragraphs: [{ text: "Unchanged content test" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    const result = await ingestPage(buf, assetId, "nb-test", store);
    await persistVersion(result, store);

    await store.hideAsset(assetId);
    let hits = await store.searchText("unchanged", 100);
    expect(hits.some((h) => h.assetId === assetId)).toBe(false);

    try {
      await ingestPage(buf, assetId, "nb-test", store);
    } catch {
      // already_indexed is expected
    }

    hits = await store.searchText("unchanged", 100);
    expect(hits.some((h) => h.assetId === assetId)).toBe(true);
  });

  it("deletes layers when clean version becomes restricted", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const buf = writeRm({ paragraphs: [{ text: "Clean then restricted" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    const result = await ingestPage(buf, assetId, "nb-test", store);
    await persistVersion(result, store);

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const postgres = (require("postgres") as { default: typeof import("postgres").default }).default;
    const checkSql = postgres(process.env.DATABASE_URL!);
    
    let hits = await store.searchText("restricted", 100);
    expect(hits.some((h) => h.assetId === assetId)).toBe(true);

    const withOcr = await addOcrLayers(result, async () => ({
      ocr: "api_key=sk-secret123456789012345678901234567890",
    }));
    await persistVersion(withOcr, store);

    const layers = await checkSql`
      SELECT COUNT(*) as count FROM page_text_layers
      WHERE version_id = (SELECT id FROM page_versions WHERE asset_id = ${assetId} LIMIT 1)
    `;
    expect(Number(layers[0]?.count ?? 0)).toBe(0);

    const versions = await checkSql`
      SELECT restricted, blob_key FROM page_versions WHERE asset_id = ${assetId} LIMIT 1
    `;
    expect(versions[0]?.restricted).toBe(true);
    expect(versions[0]?.blob_key).toBeNull();

    hits = await store.searchText("restricted", 100);
    expect(hits.some((h) => h.assetId === assetId)).toBe(false);
  });

  it("adds OCR layers after native persist and makes them searchable", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const buf = writeRm({ paragraphs: [{ text: "Native text" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    const result = await ingestPage(buf, assetId, "nb-test", store);
    await persistVersion(result, store);

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const postgres = (require("postgres") as { default: typeof import("postgres").default }).default;
    const checkSql = postgres(process.env.DATABASE_URL!);

    const beforeLayers = await checkSql`
      SELECT COUNT(*) as count FROM page_text_layers
      WHERE version_id = (SELECT id FROM page_versions WHERE asset_id = ${assetId} LIMIT 1)
    `;
    expect(Number(beforeLayers[0]?.count ?? 0)).toBe(1);

    const withOcr = await addOcrLayers(result, async () => ({
      ocr: "Handwritten recognition text",
    }));
    await persistVersion(withOcr, store);

    const afterLayers = await checkSql`
      SELECT COUNT(*) as count FROM page_text_layers
      WHERE version_id = (SELECT id FROM page_versions WHERE asset_id = ${assetId} LIMIT 1)
    `;
    expect(Number(afterLayers[0]?.count ?? 0)).toBe(2);

    const hits = await store.searchText("handwritten", 100);
    expect(hits.some((h) => h.assetId === assetId && h.provenance === "ocr")).toBe(true);
  });

  it("re-OCRs versions missing ocr layer via additive putLayers", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const buf = writeRm({ paragraphs: [{ text: "Native text only" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    
    // First persist without OCR
    const result1 = await ingestPage(buf, assetId, "nb-test", store);
    await persistVersion(result1, store);

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const postgres = (require("postgres") as { default: typeof import("postgres").default }).default;
    const checkSql = postgres(process.env.DATABASE_URL!);
    
    const versionId = await checkSql<{ id: string }[]>`
      SELECT v.id FROM page_versions v WHERE v.asset_id = ${assetId}
    `;
    expect(versionId.length).toBe(1);

    const beforeOcr = await checkSql<{ provenance: string }[]>`
      SELECT l.provenance FROM page_text_layers l
      WHERE l.version_id = ${versionId[0].id}
    `;
    expect(beforeOcr.some((row) => row.provenance === "ocr")).toBe(false);

    // Now add OCR layer directly to existing version
    await store.putLayers(versionId[0].id, [{ provenance: "ocr", text: "OCR text" }]);

    const afterOcr = await checkSql<{ provenance: string }[]>`
      SELECT l.provenance FROM page_text_layers l
      WHERE l.version_id = ${versionId[0].id}
    `;
    expect(afterOcr.some((row) => row.provenance === "ocr")).toBe(true);
    expect(afterOcr.some((row) => row.provenance === "native")).toBe(true);
  });

  it("RRF merge returns a vector-only hit", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const mockEmbed = async (text: string) => {
      // Return different embeddings based on text
      if (text.includes("quantum")) return Array(1536).fill(0.9);
      return Array(1536).fill(0.1);
    };

    // Create a page with a term that won't match keyword search
    const buf = writeRm({ paragraphs: [{ text: "quantum mechanics" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    const result = await ingestPage(buf, assetId, "nb-test", store);
    await persistVersion(result, store, mockEmbed);

    // Search with a query that only matches by vector (not keyword)
    const hits = await store.searchText("physics", 10, mockEmbed);
    
    // Should find the quantum mechanics page via vector similarity
    const match = hits.find((h) => h.assetId === assetId);
    expect(match).toBeDefined();
  });

  it("embedText failure returns null and chunk is stored without embedding", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    const failEmbed = async () => null;

    const buf = writeRm({ paragraphs: [{ text: "Test text" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    const result = await ingestPage(buf, assetId, "nb-test", store);
    await persistVersion(result, store, failEmbed);

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const postgres = (require("postgres") as { default: typeof import("postgres").default }).default;
    const checkSql = postgres(process.env.DATABASE_URL!);

    const chunks = await checkSql`
      SELECT c.embedding FROM page_chunks c
      JOIN page_versions v ON v.id = c.version_id
      WHERE v.asset_id = ${assetId}
    `;
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0].embedding).toBeNull();
  });

  it("restricted versions are never re-OCR'd", async () => {
    const store = createPostgresStore();
    if (!store) throw new Error("DATABASE_URL not set");

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const postgres = (require("postgres") as { default: typeof import("postgres").default }).default;
    const checkSql = postgres(process.env.DATABASE_URL!);

    const buf = writeRm({ paragraphs: [{ text: "password=secret123" }] });
    const assetId = `test-${Date.now()}-${Math.random()}`;
    const result = await ingestPage(buf, assetId, "nb-test", store);
    await persistVersion(result, store);

    expect(result.version.restricted).toBe(true);

    const versionId = await checkSql<{ id: string }[]>`
      SELECT v.id FROM page_versions v WHERE v.asset_id = ${assetId}
    `;
    expect(versionId.length).toBe(1);

    const layers = await checkSql<{ provenance: string }[]>`
      SELECT l.provenance FROM page_text_layers l WHERE l.version_id = ${versionId[0].id}
    `;
    expect(layers.length).toBe(0);
  });
});
