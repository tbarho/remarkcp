import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import postgres from "postgres";
import { writeRm } from "./rm-write";

const DATABASE_URL = process.env.DATABASE_URL;
const isLocalhost = DATABASE_URL && (
  DATABASE_URL.includes("localhost") ||
  DATABASE_URL.includes("127.0.0.1") ||
  DATABASE_URL.includes("@localhost:")
);
const hasDatabase = Boolean(isLocalhost);

// Mock remarkable functions
vi.mock("@/lib/remarkable", async () => {
  const actual = await vi.importActual<typeof import("@/lib/remarkable")>("@/lib/remarkable");
  return {
    ...actual,
    listDocuments: vi.fn(),
    getFile: vi.fn(),
    findRmFile: vi.fn(),
  };
});

// Mock rm utilities
vi.mock("@/lib/rm", async () => {
  const actual = await vi.importActual<typeof import("@/lib/rm")>("@/lib/rm");
  return {
    ...actual,
    hashRmBytes: vi.fn(),
  };
});

// Mock page-index store
vi.mock("@/lib/page-index", async () => {
  const actual = await vi.importActual<typeof import("@/lib/page-index")>("@/lib/page-index");
  return {
    ...actual,
    createPostgresStore: vi.fn(),
  };
});

// Mock OCR and embed
vi.mock("@/lib/page-index/models", () => ({
  ocrPage: vi.fn(),
  embedText: vi.fn(),
}));

describe.skipIf(!hasDatabase)("POST /api/index integration", () => {
  let sql: ReturnType<typeof postgres>;
  let blobPutSpy: ReturnType<typeof vi.fn>;
  let blobDelSpy: ReturnType<typeof vi.fn>;

  beforeAll(() => {
    process.env.REMARKCP_AUTH_SECRET = "test-secret";
    sql = postgres(DATABASE_URL!);
  });

  beforeEach(async () => {
    // Clear test data
    await sql`DELETE FROM page_chunks WHERE version_id LIKE 'test-%'`;
    await sql`DELETE FROM page_text_layers WHERE version_id LIKE 'test-%'`;
    await sql`DELETE FROM page_versions WHERE asset_id LIKE 'test-%'`;
    await sql`DELETE FROM page_assets WHERE id LIKE 'test-%'`;

    // Reset mocks
    vi.clearAllMocks();

    // Setup blob spies
    blobPutSpy = vi.fn().mockResolvedValue(undefined);
    blobDelSpy = vi.fn().mockResolvedValue(undefined);

    // Mock blob store
    const { createPostgresStore } = await import("@/lib/page-index");
    vi.mocked(createPostgresStore).mockReturnValue({
      putAsset: async (assetId: string, notebookId: string) => {
        await sql`
          INSERT INTO page_assets (id, notebook_id, source)
          VALUES (${assetId}, ${notebookId}, 'remarkable')
          ON CONFLICT (id) DO UPDATE SET hidden = false
        `;
      },
      putVersion: async (assetId: string, sha256: string, pngBytes: Uint8Array | null, restricted: boolean) => {
        const versionId = `test-${assetId}-${sha256}`;
        if (restricted) {
          await sql`DELETE FROM page_chunks WHERE version_id = ${versionId}`;
          await sql`DELETE FROM page_text_layers WHERE version_id = ${versionId}`;
          const existing = await sql`SELECT blob_key FROM page_versions WHERE asset_id = ${assetId} AND sha256 = ${sha256}`;
          if (existing[0]?.blob_key) {
            const delFn = blobDelSpy as unknown as (key: string) => Promise<void>;
            await delFn(existing[0].blob_key);
          }
          await sql`UPDATE page_versions SET restricted = true, blob_key = NULL WHERE asset_id = ${assetId} AND sha256 = ${sha256}`;
          return versionId;
        }
        let blobKey = null;
        if (pngBytes) {
          blobKey = `pages/${assetId}/${sha256}.png`;
          const putFn = blobPutSpy as unknown as (key: string, bytes: Uint8Array) => Promise<void>;
          await putFn(blobKey, pngBytes);
        }
        await sql`
          INSERT INTO page_versions (id, asset_id, sha256, blob_key, restricted)
          VALUES (${versionId}, ${assetId}, ${sha256}, ${blobKey}, ${restricted})
          ON CONFLICT (asset_id, sha256) DO NOTHING
        `;
        return versionId;
      },
      hasVersion: async (assetId: string, sha256: string) => {
        const result = await sql`SELECT id FROM page_versions WHERE asset_id = ${assetId} AND sha256 = ${sha256}`;
        return result.length > 0;
      },
      hideAsset: async (assetId: string) => {
        await sql`UPDATE page_assets SET hidden = true WHERE id = ${assetId}`;
      },
      searchText: async () => [],
      putLayers: async () => {},
      deleteBlob: blobDelSpy as ((key: string) => Promise<void>),
    });

    // Setup default mocks
    const { ocrPage, embedText } = await import("@/lib/page-index/models");
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "test ocr text" });
    vi.mocked(embedText).mockResolvedValue(null);
  });

  afterEach(async () => {
    await sql`DELETE FROM page_chunks WHERE version_id LIKE 'test-%'`;
    await sql`DELETE FROM page_text_layers WHERE version_id LIKE 'test-%'`;
    await sql`DELETE FROM page_versions WHERE asset_id LIKE 'test-%'`;
    await sql`DELETE FROM page_assets WHERE id LIKE 'test-%'`;
  });

  afterAll(async () => {
    await sql.end();
    delete process.env.REMARKCP_AUTH_SECRET;
  });

  async function callRoute(body?: object) {
    const { POST } = await import("@/app/api/index/route");
    const request = new Request("http://localhost/api/index", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-secret",
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return await POST(request);
  }

  it("cPages notebook with deleted page indexes exactly non-deleted pages", async () => {
    const { listDocuments, getFile, findRmFile } = await import("@/lib/remarkable");
    const { hashRmBytes } = await import("@/lib/page-index");

    const rmBytes = writeRm({ paragraphs: [{ text: "test content" }] });
    
    vi.mocked(listDocuments).mockResolvedValue([
      {
        id: "test-doc1",
        name: "cPages Test",
        type: "DocumentType",
        parent: "",
        fileType: "notebook",
        hash: "dochash",
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [
          { id: "test-doc1.content", hash: "contenthash", size: 100 },
          { id: "page1.rm", hash: "page1hash", size: 500 },
          { id: "page2.rm", hash: "page2hash", size: 500 },
        ],
      },
    ]);

    vi.mocked(getFile).mockImplementation(async (entry) => {
      if (entry.id === "test-doc1.content") {
        return new TextEncoder().encode(JSON.stringify({
          cPages: {
            pages: [
              { id: "page1", idx: 0, deleted: false },
              { id: "page2", idx: 1, deleted: true }, // deleted
            ],
          },
        }));
      }
      return rmBytes;
    });

    vi.mocked(findRmFile).mockImplementation((files, pageId: string) => {
      return files.find((f) => f.id === `${pageId}.rm`);
    });

    vi.mocked(hashRmBytes).mockReturnValue("page1hash");

    const response = await callRoute();
    expect(response.status).toBe(200);
    const body = await response.json();
    
    expect(body.processed).toBe(1); // Only page1
    expect(body.done).toBe(true);

    const assets = await sql`SELECT id FROM page_assets WHERE id LIKE 'test-%'`;
    expect(assets.length).toBe(1);
    expect(assets[0].id).toBe("test-doc1/page1");
  });

  it("second POST after full walk skips downloads and returns skipped count", async () => {
    const { listDocuments, getFile, findRmFile } = await import("@/lib/remarkable");
    const { hashRmBytes } = await import("@/lib/page-index");

    const rmBytes = writeRm({ paragraphs: [{ text: "test content" }] });
    
    vi.mocked(listDocuments).mockResolvedValue([
      {
        id: "test-doc2",
        name: "Test",
        type: "DocumentType",
        parent: "",
        fileType: "notebook",
        hash: "dochash",
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [
          { id: "test-doc2.content", hash: "contenthash", size: 100 },
          { id: "page1.rm", hash: "page1hash", size: 500 },
        ],
      },
    ]);

    vi.mocked(getFile).mockImplementation(async (entry) => {
      if (entry.id === "test-doc2.content") {
        return new TextEncoder().encode(JSON.stringify({ pages: ["page1"] }));
      }
      return rmBytes;
    });

    vi.mocked(findRmFile).mockReturnValue({ id: "page1.rm", hash: "page1hash", size: 500 });
    vi.mocked(hashRmBytes).mockReturnValue("page1hash");

    // First POST
    await callRoute();
    
    // Reset getFile mock to track second call
    vi.mocked(getFile).mockClear();
    vi.mocked(getFile).mockImplementation(async (entry) => {
      if (entry.id === "test-doc2.content") {
        return new TextEncoder().encode(JSON.stringify({ pages: ["page1"] }));
      }
      throw new Error("Should not download .rm file");
    });

    // Second POST
    const response2 = await callRoute();
    expect(response2.status).toBe(200);
    const body2 = await response2.json();
    
    expect(body2.skipped).toBe(1);
    expect(body2.processed).toBe(0);
    
    // Verify .rm file was not requested
    const rmCalls = vi.mocked(getFile).mock.calls.filter((call) => call[0].id.endsWith(".rm"));
    expect(rmCalls.length).toBe(0);
  });

  it("OCR fails then succeeds creates no duplicate chunks", async () => {
    const { listDocuments, getFile, findRmFile } = await import("@/lib/remarkable");
    const { hashRmBytes } = await import("@/lib/page-index");
    const { ocrPage } = await import("@/lib/page-index/models");

    const rmBytes = writeRm({ paragraphs: [{ text: "test content" }] });
    
    vi.mocked(listDocuments).mockResolvedValue([
      {
        id: "test-doc3",
        name: "Test",
        type: "DocumentType",
        parent: "",
        fileType: "notebook",
        hash: "dochash",
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [
          { id: "test-doc3.content", hash: "contenthash", size: 100 },
          { id: "page1.rm", hash: "page1hash", size: 500 },
        ],
      },
    ]);

    vi.mocked(getFile).mockImplementation(async (entry) => {
      if (entry.id === "test-doc3.content") {
        return new TextEncoder().encode(JSON.stringify({ pages: ["page1"] }));
      }
      return rmBytes;
    });

    vi.mocked(findRmFile).mockReturnValue({ id: "page1.rm", hash: "page1hash", size: 500 });
    vi.mocked(hashRmBytes).mockReturnValue("page1hash");

    // First POST: OCR fails
    vi.mocked(ocrPage).mockRejectedValueOnce(new Error("OCR failed"));
    const response1 = await callRoute();
    expect(response1.status).toBe(200);
    const body1 = await response1.json();
    expect(body1.failed).toBe(1);

    // Second POST: OCR succeeds
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "handwritten text" });
    const response2 = await callRoute();
    expect(response2.status).toBe(200);
    const body2 = await response2.json();
    expect(body2.processed).toBe(1);

    // Check database: should have exactly 1 native chunk and 1 ocr chunk
    const versionId = await sql`SELECT id FROM page_versions WHERE asset_id = 'test-doc3/page1'`;
    expect(versionId.length).toBe(1);

    const layers = await sql`SELECT provenance FROM page_text_layers WHERE version_id = ${versionId[0].id}`;
    expect(layers).toHaveLength(2);
    expect(layers.map((l) => l.provenance).sort()).toEqual(["native", "ocr"]);

    const chunks = await sql`SELECT layer_id FROM page_chunks WHERE version_id = ${versionId[0].id}`;
    expect(chunks).toHaveLength(2); // No duplicates
  });

  it("OCR returns credential on re-OCR: restricted, blob del called, blob_key NULL", async () => {
    const { listDocuments, getFile, findRmFile } = await import("@/lib/remarkable");
    const { hashRmBytes } = await import("@/lib/page-index");
    const { ocrPage } = await import("@/lib/page-index/models");

    const rmBytes = writeRm({ paragraphs: [{ text: "test content" }] });
    
    vi.mocked(listDocuments).mockResolvedValue([
      {
        id: "test-doc4",
        name: "Test",
        type: "DocumentType",
        parent: "",
        fileType: "notebook",
        hash: "dochash",
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [
          { id: "test-doc4.content", hash: "contenthash", size: 100 },
          { id: "page1.rm", hash: "page1hash", size: 500 },
        ],
      },
    ]);

    vi.mocked(getFile).mockImplementation(async (entry) => {
      if (entry.id === "test-doc4.content") {
        return new TextEncoder().encode(JSON.stringify({ pages: ["page1"] }));
      }
      return rmBytes;
    });

    vi.mocked(findRmFile).mockReturnValue({ id: "page1.rm", hash: "page1hash", size: 500 });
    vi.mocked(hashRmBytes).mockReturnValue("page1hash");

    // First POST: clean OCR
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "clean text" });
    await callRoute();

    // Second POST: OCR returns credential
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "password: secret123" });
    const response = await callRoute();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.restricted).toBe(1);

    // Check database: restricted, no layers, no chunks
    const version = await sql`SELECT restricted, blob_key FROM page_versions WHERE asset_id = 'test-doc4/page1'`;
    expect(version[0].restricted).toBe(true);
    expect(version[0].blob_key).toBeNull();

    const layers = await sql`SELECT id FROM page_text_layers WHERE version_id = ${version[0].id}`;
    expect(layers).toHaveLength(0);

    const chunks = await sql`SELECT id FROM page_chunks WHERE version_id = ${version[0].id}`;
    expect(chunks).toHaveLength(0);

    // Blob del was called
    expect(blobDelSpy).toHaveBeenCalled();
  });

  it("blob del throws during restriction: version restricted, blob_key kept", async () => {
    const { listDocuments, getFile, findRmFile } = await import("@/lib/remarkable");
    const { hashRmBytes } = await import("@/lib/page-index");
    const { ocrPage } = await import("@/lib/page-index/models");

    const rmBytes = writeRm({ paragraphs: [{ text: "test content" }] });
    
    blobDelSpy.mockRejectedValue(new Error("Blob delete failed"));

    vi.mocked(listDocuments).mockResolvedValue([
      {
        id: "test-doc5",
        name: "Test",
        type: "DocumentType",
        parent: "",
        fileType: "notebook",
        hash: "dochash",
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [
          { id: "test-doc5.content", hash: "contenthash", size: 100 },
          { id: "page1.rm", hash: "page1hash", size: 500 },
        ],
      },
    ]);

    vi.mocked(getFile).mockImplementation(async (entry) => {
      if (entry.id === "test-doc5.content") {
        return new TextEncoder().encode(JSON.stringify({ pages: ["page1"] }));
      }
      return rmBytes;
    });

    vi.mocked(findRmFile).mockReturnValue({ id: "page1.rm", hash: "page1hash", size: 500 });
    vi.mocked(hashRmBytes).mockReturnValue("page1hash");

    // First POST: clean
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "clean" });
    await callRoute();

    // Second POST: credential
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "PIN: 1234" });
    const response = await callRoute();
    expect(response.status).toBe(200);

    // Check: restricted but blob_key kept
    const version = await sql`SELECT restricted, blob_key FROM page_versions WHERE asset_id = 'test-doc5/page1'`;
    expect(version[0].restricted).toBe(true);
    expect(version[0].blob_key).not.toBeNull();
  });

  it(".content fetch fails: done=false, no assets hidden", async () => {
    const { listDocuments, getFile } = await import("@/lib/remarkable");

    vi.mocked(listDocuments).mockResolvedValue([
      {
        id: "test-doc6a",
        name: "Good",
        type: "DocumentType",
        parent: "",
        fileType: "notebook",
        hash: "hash1",
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [{ id: "test-doc6a.content", hash: "c1", size: 100 }],
      },
      {
        id: "test-doc6b",
        name: "Bad",
        type: "DocumentType",
        parent: "",
        fileType: "notebook",
        hash: "hash2",
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [{ id: "test-doc6b.content", hash: "c2", size: 100 }],
      },
    ]);

    vi.mocked(getFile).mockImplementation(async (entry) => {
      if (entry.id === "test-doc6a.content") {
        return new TextEncoder().encode(JSON.stringify({ pages: [] }));
      }
      throw new Error("Network error");
    });

    // Create an existing asset that should not be hidden
    await sql`INSERT INTO page_assets (id, notebook_id, source) VALUES ('test-old-asset', 'nb-old', 'remarkable')`;

    const response = await callRoute();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.done).toBe(false);

    // Check no assets were hidden
    const hidden = await sql`SELECT id FROM page_assets WHERE source = 'remarkable' AND hidden = true`;
    expect(hidden).toHaveLength(0);
  });

  it("notebook removed from library: hidden after next complete walk", async () => {
    const { listDocuments, getFile, findRmFile } = await import("@/lib/remarkable");
    const { hashRmBytes } = await import("@/lib/page-index");

    const rmBytes = writeRm({ paragraphs: [{ text: "test content" }] });

    // First walk: notebook present
    vi.mocked(listDocuments).mockResolvedValue([
      {
        id: "test-doc7",
        name: "Test",
        type: "DocumentType",
        parent: "",
        fileType: "notebook",
        hash: "hash",
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [
          { id: "test-doc7.content", hash: "c", size: 100 },
          { id: "page1.rm", hash: "p1", size: 500 },
        ],
      },
    ]);

    vi.mocked(getFile).mockImplementation(async (entry) => {
      if (entry.id === "test-doc7.content") {
        return new TextEncoder().encode(JSON.stringify({ pages: ["page1"] }));
      }
      return rmBytes;
    });

    vi.mocked(findRmFile).mockReturnValue({ id: "page1.rm", hash: "p1", size: 500 });
    vi.mocked(hashRmBytes).mockReturnValue("p1");

    await callRoute();

    // Check asset exists and not hidden
    let assets = await sql`SELECT hidden FROM page_assets WHERE id = 'test-doc7/page1'`;
    expect(assets[0].hidden).toBe(false);

    // Second walk: notebook removed
    vi.mocked(listDocuments).mockResolvedValue([]);
    
    const response2 = await callRoute();
    const body2 = await response2.json();
    expect(body2.done).toBe(true);

    // Check asset is hidden
    assets = await sql`SELECT hidden FROM page_assets WHERE id = 'test-doc7/page1'`;
    expect(assets[0].hidden).toBe(true);

    // Third walk: notebook restored
    vi.mocked(listDocuments).mockResolvedValue([
      {
        id: "test-doc7",
        name: "Test",
        type: "DocumentType",
        parent: "",
        fileType: "notebook",
        hash: "hash",
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [
          { id: "test-doc7.content", hash: "c", size: 100 },
          { id: "page1.rm", hash: "p1", size: 500 },
        ],
      },
    ]);

    await callRoute();

    // Check asset is unhidden
    assets = await sql`SELECT hidden FROM page_assets WHERE id = 'test-doc7/page1'`;
    expect(assets[0].hidden).toBe(false);
  });

  it("notebook in trashed folder: not indexed", async () => {
    const { listDocuments } = await import("@/lib/remarkable");

    vi.mocked(listDocuments).mockResolvedValue([
      {
        id: "folder-trash",
        name: "TrashedFolder",
        type: "CollectionType",
        parent: "trash",
        fileType: "",
        hash: "h1",
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [],
      },
      {
        id: "test-doc8",
        name: "InTrash",
        type: "DocumentType",
        parent: "folder-trash",
        fileType: "notebook",
        hash: "h2",
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [{ id: "test-doc8.content", hash: "c", size: 100 }],
      },
    ]);

    const response = await callRoute();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.processed).toBe(0);

    const assets = await sql`SELECT id FROM page_assets WHERE id LIKE 'test-doc8/%'`;
    expect(assets).toHaveLength(0);
  });

  it("deadline reached: returns done=false and does not hide", async () => {
    const { listDocuments } = await import("@/lib/remarkable");

    vi.mocked(listDocuments).mockResolvedValue(
      Array.from({ length: 100 }, (_, i) => ({
        id: `doc${i}`,
        name: `Doc${i}`,
        type: "DocumentType" as const,
        parent: "",
        fileType: "notebook",
        hash: `h${i}`,
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [{ id: `doc${i}.content`, hash: `c${i}`, size: 100 }],
      }))
    );

    // Override maxDuration to trigger deadline quickly
    vi.doMock("@/app/api/index/route", async () => {
      const actual = await vi.importActual<typeof import("@/app/api/index/route")>("@/app/api/index/route");
      return { ...actual, maxDuration: 1 }; // 1 second
    });

    await new Promise((resolve) => setTimeout(resolve, 1100)); // Wait past deadline

    const response = await callRoute();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.done).toBe(false);
    expect(body.documentsRemaining).toBeGreaterThan(0);
  });

  it("concurrent POST while lock held: returns 409", async () => {
    const { listDocuments, getFile } = await import("@/lib/remarkable");

    // Setup a slow operation
    vi.mocked(listDocuments).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return [];
    });

    vi.mocked(getFile).mockResolvedValue(new TextEncoder().encode(JSON.stringify({ pages: [] })));

    // Start first request (don't await)
    const request1Promise = callRoute();

    // Wait a bit, then try second request
    await new Promise((resolve) => setTimeout(resolve, 100));
    const response2 = await callRoute();

    expect(response2.status).toBe(409);
    const body2 = await response2.json();
    expect(body2.error).toContain("already in progress");

    // Wait for first to complete
    await request1Promise;
  });

  it("hash mismatch: stored under computed hash, next POST does not re-download", async () => {
    const { listDocuments, getFile, findRmFile } = await import("@/lib/remarkable");
    const { hashRmBytes } = await import("@/lib/page-index");

    const rmBytes = writeRm({ paragraphs: [{ text: "test content" }] });

    vi.mocked(listDocuments).mockResolvedValue([
      {
        id: "test-doc11",
        name: "Test",
        type: "DocumentType",
        parent: "",
        fileType: "notebook",
        hash: "hash",
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [
          { id: "test-doc11.content", hash: "c", size: 100 },
          { id: "page1.rm", hash: "entryHash", size: 500 },
        ],
      },
    ]);

    vi.mocked(getFile).mockImplementation(async (entry) => {
      if (entry.id === "test-doc11.content") {
        return new TextEncoder().encode(JSON.stringify({ pages: ["page1"] }));
      }
      return rmBytes;
    });

    vi.mocked(findRmFile).mockReturnValue({ id: "page1.rm", hash: "entryHash", size: 500 });
    vi.mocked(hashRmBytes).mockReturnValue("computedHash"); // Different!

    // First POST
    await callRoute();

    // Check stored under computed hash
    const version = await sql`SELECT sha256 FROM page_versions WHERE asset_id = 'test-doc11/page1'`;
    expect(version[0].sha256).toBe("computedHash");

    // Second POST: should not download again
    vi.mocked(getFile).mockClear();
    vi.mocked(getFile).mockImplementation(async (entry) => {
      if (entry.id === "test-doc11.content") {
        return new TextEncoder().encode(JSON.stringify({ pages: ["page1"] }));
      }
      throw new Error("Should not download .rm");
    });

    const response2 = await callRoute();
    expect(response2.status).toBe(200);
    const body2 = await response2.json();
    expect(body2.skipped).toBe(1);

    const rmCalls = vi.mocked(getFile).mock.calls.filter((call) => call[0].id.endsWith(".rm"));
    expect(rmCalls).toHaveLength(0);
  });

  it("search_pages returns OCR text, not restricted page", async () => {
    const { listDocuments, getFile, findRmFile } = await import("@/lib/remarkable");
    const { hashRmBytes } = await import("@/lib/page-index");
    const { ocrPage } = await import("@/lib/page-index/models");

    const rmBytes = writeRm({ paragraphs: [{ text: "test content" }] });

    // Index two pages: one clean, one restricted
    vi.mocked(listDocuments).mockResolvedValue([
      {
        id: "test-doc12a",
        name: "Clean",
        type: "DocumentType",
        parent: "",
        fileType: "notebook",
        hash: "h1",
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [
          { id: "test-doc12a.content", hash: "c1", size: 100 },
          { id: "page1.rm", hash: "p1", size: 500 },
        ],
      },
      {
        id: "test-doc12b",
        name: "Secret",
        type: "DocumentType",
        parent: "",
        fileType: "notebook",
        hash: "h2",
        lastModified: "2023-01-01T00:00:00.000Z",
        files: [
          { id: "test-doc12b.content", hash: "c2", size: 100 },
          { id: "page1.rm", hash: "p2", size: 500 },
        ],
      },
    ]);

    vi.mocked(getFile).mockImplementation(async (entry) => {
      if (entry.id.endsWith(".content")) {
        return new TextEncoder().encode(JSON.stringify({ pages: ["page1"] }));
      }
      return rmBytes;
    });

    vi.mocked(findRmFile).mockImplementation((files, pageId: string) => {
      return files.find((f) => f.id === `${pageId}.rm`);
    });

    vi.mocked(hashRmBytes).mockImplementation((bytes) => {
      return bytes === rmBytes ? "p1" : "p2";
    });

    vi.mocked(ocrPage).mockImplementation(async (pngBytes) => {
      // Different OCR for different pages
      return { ocr: pngBytes.length > 100 ? "findable word" : "password: secret" };
    });

    await callRoute();

    // Now search using searchText
    const { createPostgresStore } = await import("@/lib/page-index");
    const store = createPostgresStore();
    if (!store) throw new Error("No store");

    const realStore = {
      ...store,
      searchText: async (query: string, limit: number) => {
        const results = await sql`
          WITH latest_versions AS (
            SELECT DISTINCT ON (a.id) v.id as version_id, a.id as asset_id, a.notebook_id
            FROM page_assets a
            JOIN page_versions v ON v.asset_id = a.id
            WHERE NOT a.hidden AND NOT v.restricted
            ORDER BY a.id, v.created_at DESC
          ),
          keyword_ranked AS (
            SELECT lv.asset_id, lv.notebook_id, c.text,
                   ts_rank(c.tsvector, plainto_tsquery('english', ${query})) as rank
            FROM latest_versions lv
            JOIN page_chunks c ON c.version_id = lv.version_id
            WHERE c.tsvector @@ plainto_tsquery('english', ${query})
          )
          SELECT asset_id as "assetId", notebook_id as "notebookId", text
          FROM keyword_ranked
          WHERE rank > 0
          ORDER BY rank DESC
          LIMIT ${limit}
        `;
        return results.map((r) => ({
          assetId: r.assetId,
          notebookId: r.notebookId,
          text: r.text,
        }));
      },
    };

    const hits = await realStore.searchText("findable", 10);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].assetId).toBe("test-doc12a/page1");
    expect(hits.every((h) => !h.assetId.includes("test-doc12b"))).toBe(true);
  });
});
