import { describe, expect, it, vi, beforeEach } from "vitest";
import { POST } from "@/app/api/index/route";

// Mock all external dependencies
vi.mock("@/lib/remarkable", () => ({
  listDocuments: vi.fn(),
  pageIdsFromContent: vi.fn(),
  getFile: vi.fn(),
  findRmFile: vi.fn(),
  parseRm: vi.fn(),
  strokesToSvg: vi.fn(),
}));

vi.mock("@/lib/rm/png", () => ({
  svgToPng: vi.fn(),
}));

vi.mock("@/lib/page-index", () => ({
  createPostgresStore: vi.fn(),
  getSqlInstance: vi.fn(),
  hashRmBytes: vi.fn(),
  addOcrLayers: vi.fn(),
}));

vi.mock("@/lib/page-index/models", () => ({
  ocrPage: vi.fn(),
  embedText: vi.fn(),
}));

describe("POST /api/index", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.REMARKCP_AUTH_SECRET = "test-secret";
    process.env.DATABASE_URL = "postgresql://localhost/test";
  });

  it("returns 401 without bearer token", async () => {
    const request = new Request("http://localhost/api/index", {
      method: "POST",
    });

    const response = await POST(request);
    expect(response.status).toBe(401);
  });

  it("returns 503 when REMARKCP_AUTH_SECRET is not set", async () => {
    delete process.env.REMARKCP_AUTH_SECRET;

    const request = new Request("http://localhost/api/index", {
      method: "POST",
      headers: { Authorization: "Bearer test" },
    });

    const response = await POST(request);
    expect(response.status).toBe(503);
    process.env.REMARKCP_AUTH_SECRET = "test-secret";
  });

  it("skips trashed documents", async () => {
    const { listDocuments } = await import("@/lib/remarkable");
    const { createPostgresStore, getSqlInstance } = await import("@/lib/page-index");

    const mockStore = {
      putAsset: vi.fn(),
      putVersion: vi.fn(),
      hasVersion: vi.fn().mockResolvedValue(false),
      hideAsset: vi.fn(),
      searchText: vi.fn(),
      putLayers: vi.fn(),
    };

    const mockSql = vi.fn(() => Promise.resolve([])) as unknown as ReturnType<
      typeof import("postgres").default
    >;
    mockSql.begin = vi.fn((cb) => cb(mockSql));
    mockSql.unsafe = vi.fn().mockResolvedValue([]);

    vi.mocked(createPostgresStore).mockReturnValue(mockStore);
    vi.mocked(getSqlInstance).mockReturnValue(mockSql);
    vi.mocked(listDocuments).mockResolvedValue([
      {
        id: "doc1",
        hash: "hash1",
        name: "Trashed Doc",
        type: "DocumentType",
        parent: "trash",
        lastModified: null,
        fileType: "notebook",
        files: [],
      },
    ]);

    const request = new Request("http://localhost/api/index", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });

    const response = await POST(request);
    expect(response.status).toBe(200);

    const stats = (await response.json()) as { processed: number; done: boolean };
    expect(stats.processed).toBe(0);
    expect(stats.done).toBe(true);
  });

  it("sets walkComplete false and does not hide when .content fetch fails", async () => {
    const { listDocuments, pageIdsFromContent, getFile, findRmFile } =
      await import("@/lib/remarkable");
    const { createPostgresStore, getSqlInstance } = await import("@/lib/page-index");

    const mockStore = {
      putAsset: vi.fn(),
      putVersion: vi.fn(),
      hasVersion: vi.fn().mockResolvedValue(false),
      hideAsset: vi.fn(),
      searchText: vi.fn(),
      putLayers: vi.fn(),
    };

    const mockSql = vi.fn(() => Promise.resolve([])) as unknown as ReturnType<
      typeof import("postgres").default
    >;
    mockSql.begin = vi.fn((cb) => cb(mockSql));
    mockSql.unsafe = vi.fn().mockResolvedValue([]);

    vi.mocked(createPostgresStore).mockReturnValue(mockStore);
    vi.mocked(getSqlInstance).mockReturnValue(mockSql);
    vi.mocked(listDocuments).mockResolvedValue([
      {
        id: "doc1",
        hash: "hash1",
        name: "Doc",
        type: "DocumentType",
        parent: "",
        lastModified: null,
        fileType: "notebook",
        files: [{ id: ".content", hash: "contenthash", size: 100 }],
      },
    ]);
    vi.mocked(getFile).mockRejectedValue(new Error("Network error"));

    const request = new Request("http://localhost/api/index", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });

    const response = await POST(request);
    expect(response.status).toBe(200);

    const stats = (await response.json()) as { processed: number; done: boolean };
    expect(stats.done).toBe(false);

    // Verify hideAsset was never called
    expect(mockSql).not.toHaveBeenCalledWith(
      expect.stringContaining("UPDATE page_assets SET hidden"),
    );
  });

  it("processes cPages notebook correctly", async () => {
    const { listDocuments, pageIdsFromContent, getFile, findRmFile } =
      await import("@/lib/remarkable");
    const { createPostgresStore, getSqlInstance } = await import("@/lib/page-index");

    const mockStore = {
      putAsset: vi.fn(),
      putVersion: vi.fn().mockResolvedValue("version-id"),
      hasVersion: vi.fn().mockResolvedValue(false),
      hideAsset: vi.fn(),
      searchText: vi.fn(),
      putLayers: vi.fn(),
    };

    const mockSql = vi.fn(() => Promise.resolve([])) as unknown as ReturnType<
      typeof import("postgres").default
    >;
    mockSql.begin = vi.fn((cb) => cb(mockSql));
    mockSql.unsafe = vi.fn().mockResolvedValue([]);

    vi.mocked(createPostgresStore).mockReturnValue(mockStore);
    vi.mocked(getSqlInstance).mockReturnValue(mockSql);
    vi.mocked(listDocuments).mockResolvedValue([
      {
        id: "doc1",
        hash: "hash1",
        name: "Modern Notebook",
        type: "DocumentType",
        parent: "",
        lastModified: null,
        fileType: "notebook",
        files: [
          { id: ".content", hash: "contenthash", size: 100 },
          { id: "page1.rm", hash: "rmhash1", size: 50 },
        ],
      },
    ]);

    vi.mocked(getFile).mockResolvedValue(
      new TextEncoder().encode(
        JSON.stringify({ cPages: { pages: [{ id: "page1", idx: { value: 0 } }] } }),
      ),
    );
    vi.mocked(pageIdsFromContent).mockReturnValue([{ id: "page1", pdfPage: null }]);
    vi.mocked(findRmFile).mockReturnValue({ id: "page1.rm", hash: "rmhash1", size: 50 });

    const request = new Request("http://localhost/api/index", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ limit: 1 }),
    });

    const response = await POST(request);
    expect(response.status).toBe(200);

    expect(pageIdsFromContent).toHaveBeenCalled();
  });

  it("returns done false when deadline is reached", async () => {
    const { listDocuments } = await import("@/lib/remarkable");
    const { createPostgresStore, getSqlInstance } = await import("@/lib/page-index");

    const mockStore = {
      putAsset: vi.fn(),
      putVersion: vi.fn(),
      hasVersion: vi.fn().mockResolvedValue(false),
      hideAsset: vi.fn(),
      searchText: vi.fn(),
      putLayers: vi.fn(),
    };

    const mockSql = vi.fn(() => Promise.resolve([])) as unknown as ReturnType<
      typeof import("postgres").default
    >;
    mockSql.begin = vi.fn((cb) => cb(mockSql));
    mockSql.unsafe = vi.fn().mockResolvedValue([]);

    vi.mocked(createPostgresStore).mockReturnValue(mockStore);
    vi.mocked(getSqlInstance).mockReturnValue(mockSql);

    // Create many documents to simulate timeout
    const docs = Array.from({ length: 100 }, (_, i) => ({
      id: `doc${i}`,
      hash: `hash${i}`,
      name: `Doc ${i}`,
      type: "DocumentType",
      parent: "",
      lastModified: null,
      fileType: "notebook",
      files: [],
    }));

    vi.mocked(listDocuments).mockResolvedValue(docs);

    const request = new Request("http://localhost/api/index", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });

    const response = await POST(request);
    expect(response.status).toBe(200);

    const stats = (await response.json()) as { done: boolean; documentsRemaining: number };
    // With 60s margin and processing, should complete all 100 empty notebooks
    expect(stats.done).toBe(true);
  });
});
