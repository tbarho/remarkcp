import { createHash } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Document, FileEntry } from "@/lib/remarkable";
import { writeLine, writeRm } from "./rm-write";

// Writes and truncates page_* tables: never run against a hosted database.
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const hasDatabase = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);

const cloud = vi.hoisted(() => ({
  library: { documents: [] as Document[], complete: true },
  blobs: new Map<string, Uint8Array>(),
}));

vi.mock("@/lib/remarkable", async () => {
  const actual = await vi.importActual<typeof import("@/lib/remarkable")>("@/lib/remarkable");
  return {
    ...actual,
    listLibrary: vi.fn(async () => cloud.library),
    getFile: vi.fn(async (entry: FileEntry) => {
      const bytes = cloud.blobs.get(entry.hash);
      if (!bytes) throw new Error("not found");
      return bytes;
    }),
  };
});

vi.mock("@/lib/page-index/models", () => ({
  ocrPage: vi.fn(),
  embedText: vi.fn(),
}));

vi.mock("@vercel/blob", () => ({
  put: vi.fn(async () => ({ url: "https://blob.invalid/x" })),
  del: vi.fn(async () => undefined),
}));

const { POST } = await import("@/app/api/index/route");
const { searchPages } = await import("@/lib/page-index/search");
const { getFile, listLibrary } = await import("@/lib/remarkable");
const { ocrPage, embedText } = await import("@/lib/page-index/models");
const { put, del } = await import("@vercel/blob");

const SECRET = "test-secret";

function sha(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// Page ids must be UUIDs; tests name pages "p1" and map them both ways.
const names = new Map<string, string>();
function uid(name: string): string {
  const id = `00000000-0000-4000-8000-${Buffer.from(name).toString("hex").padStart(12, "0")}`;
  names.set(id, name);
  return id;
}

// "nb1/p1" -> "nb1/<uuid of p1>", and back.
function asset(short: string): string {
  const [nb, page] = short.split("/");
  return `${nb}/${uid(page)}`;
}
function short(assetId: string): string {
  const [nb, page] = assetId.split("/");
  return `${nb}/${names.get(page) ?? page}`;
}

function typed(text: string): Uint8Array {
  return writeRm({ paragraphs: [{ text }] });
}

function ink(seed: number): Uint8Array {
  return writeRm({
    extra: [writeLine({ tool: 2, color: 0, points: [{ x: 0, y: 0 }, { x: seed, y: seed }] })],
  });
}

// blank: listed in .content but never drawn, so the cloud has no .rm for it
// size overrides the listed entry size.
type Page = { id: string; bytes: Uint8Array; entryHash?: string; deleted?: boolean; blank?: boolean; size?: number };

function notebook(
  id: string,
  pages: Page[],
  opts: { parent?: string; format?: "cPages" | "pages"; content?: string | null } = {},
): Document {
  const contentHash = `content-${id}`;
  const files: FileEntry[] = [];
  if (opts.content !== null) {
    files.push({ id: `${id}.content`, hash: contentHash, size: 10 });
    const body =
      opts.content ??
      JSON.stringify(
        opts.format === "pages"
          ? { pages: pages.map((p) => uid(p.id)) }
          : {
              cPages: {
                pages: pages.map((p, i) => ({
                  id: uid(p.id),
                  idx: { value: `a${i}` },
                  ...(p.deleted ? { deleted: { value: 1 } } : {}),
                })),
              },
            },
      );
    cloud.blobs.set(contentHash, new TextEncoder().encode(body));
  }
  for (const page of pages) {
    if (page.blank) continue;
    const hash = page.entryHash ?? sha(page.bytes);
    cloud.blobs.set(hash, page.bytes);
    files.push({ id: `${id}/${uid(page.id)}.rm`, hash, size: page.size ?? page.bytes.length });
  }
  return {
    id,
    hash: `doc-${id}`,
    name: id,
    type: "DocumentType",
    parent: opts.parent ?? "",
    lastModified: null,
    fileType: "notebook",
    files,
  };
}

function folder(id: string, parent = ""): Document {
  return { id, hash: id, name: id, type: "CollectionType", parent, lastModified: null, fileType: "", files: [] };
}

function setLibrary(documents: Document[], complete = true) {
  cloud.library = { documents, complete };
}

async function post(body?: unknown, token = SECRET): Promise<Response> {
  return POST(
    new Request("http://localhost/api/index", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

async function pass(body?: unknown) {
  const res = await post(body);
  expect(res.status).toBe(200);
  return (await res.json()) as {
    processed: number;
    skipped: number;
    restricted: number;
    unsupported: number;
    failed: number;
    unembedded: number;
    documentsRemaining: number;
    done: boolean;
  };
}

function rmDownloads(): string[] {
  return vi
    .mocked(getFile)
    .mock.calls.map(([entry]) => entry.id)
    .filter((id) => id.endsWith(".rm"))
    .map((id) => `${short(id.slice(0, -3))}.rm`);
}

describe.skipIf(!hasDatabase)("POST /api/index", () => {
  let sql: ReturnType<typeof postgres>;

  async function versions(assetId: string) {
    return sql<{ id: string; sha256: string; entry_hash: string | null; restricted: boolean; blob_key: string | null }[]>`
      SELECT id, sha256, entry_hash, restricted, blob_key FROM page_versions
      WHERE asset_id = ${asset(assetId)} ORDER BY created_at
    `;
  }

  async function layers(assetId: string) {
    return sql<{ provenance: string; text: string; chunks: number; embedded: number }[]>`
      SELECT l.provenance, l.text,
        (SELECT COUNT(*)::int FROM page_chunks c WHERE c.layer_id = l.id) AS chunks,
        (SELECT COUNT(*)::int FROM page_chunks c WHERE c.layer_id = l.id AND c.embedding IS NOT NULL) AS embedded
      FROM page_text_layers l JOIN page_versions v ON v.id = l.version_id
      WHERE v.asset_id = ${asset(assetId)} ORDER BY l.provenance
    `;
  }

  async function chunkCount(assetId: string): Promise<number> {
    const [row] = await sql<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM page_chunks c JOIN page_versions v ON v.id = c.version_id
      WHERE v.asset_id = ${asset(assetId)}
    `;
    return row.n;
  }

  async function hidden(): Promise<Record<string, boolean>> {
    const rows = await sql<{ id: string; hidden: boolean }[]>`SELECT id, hidden FROM page_assets`;
    return Object.fromEntries(rows.map((r) => [short(r.id), r.hidden]));
  }

  // A clean version from an earlier run: native layer and PNG, but no OCR layer.
  async function seedWithoutOcr(shortId: string, bytes: Uint8Array, blobKey: string | null) {
    const assetId = asset(shortId);
    await sql`INSERT INTO page_assets (id, notebook_id) VALUES (${assetId}, ${assetId.split("/")[0]})`;
    await sql`INSERT INTO page_versions (id, asset_id, sha256, blob_key) VALUES ('v-seed', ${assetId}, ${sha(bytes)}, ${blobKey})`;
    await sql`UPDATE page_assets SET current_version_id = 'v-seed' WHERE id = ${assetId}`;
    await sql`INSERT INTO page_text_layers (id, version_id, provenance, text) VALUES ('l-seed', 'v-seed', 'native', 'meeting notes')`;
    await sql`INSERT INTO page_chunks (id, version_id, layer_id, text, tsvector) VALUES ('c-seed', 'v-seed', 'l-seed', 'meeting notes', to_tsvector('english', 'meeting notes'))`;
  }

  beforeAll(() => {
    sql = postgres(DATABASE_URL, { max: 2 });
  });

  afterAll(async () => {
    await sql.end();
  });

  beforeEach(async () => {
    await sql`TRUNCATE page_chunks, page_text_layers, page_versions, page_assets, index_lease`;
    process.env.REMARKCP_AUTH_SECRET = SECRET;
    process.env.DATABASE_URL = DATABASE_URL;
    process.env.BLOB_STORE_ID = "store_test";
    vi.clearAllMocks();
    vi.restoreAllMocks();
    cloud.blobs.clear();
    setLibrary([]);
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "handwritten groceries" });
    vi.mocked(embedText).mockResolvedValue(null);
    vi.mocked(put).mockResolvedValue({ url: "https://blob.invalid/x" } as Awaited<ReturnType<typeof put>>);
    vi.mocked(del).mockResolvedValue(undefined);
  });

  it("rejects requests without the bearer secret", async () => {
    expect((await post(undefined, "wrong")).status).toBe(401);
    delete process.env.REMARKCP_AUTH_SECRET;
    expect((await post()).status).toBe(503);
    expect(listLibrary).not.toHaveBeenCalled();
  });

  it("returns 503 when DATABASE_URL is unset", async () => {
    delete process.env.DATABASE_URL;
    const res = await post();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "unconfigured" });
    expect(listLibrary).not.toHaveBeenCalled();
  });

  // Each case undoes one late step of schema.sql, as a partly applied file would.
  it.each([
    [
      "uq_page_chunks_layer",
      "ALTER INDEX uq_page_chunks_layer RENAME TO uq_page_chunks_layer_old",
      "ALTER INDEX uq_page_chunks_layer_old RENAME TO uq_page_chunks_layer",
    ],
    [
      "index_lease",
      "ALTER TABLE index_lease RENAME TO index_lease_old",
      "ALTER TABLE index_lease_old RENAME TO index_lease",
    ],
    [
      "current_version_id",
      "ALTER TABLE page_assets RENAME COLUMN current_version_id TO current_version_id_old",
      "ALTER TABLE page_assets RENAME COLUMN current_version_id_old TO current_version_id",
    ],
  ])("returns 503 and runs no DDL without %s", async (_name, undo, redo) => {
    await sql.unsafe(undo);
    try {
      const res = await post();
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "schema_missing" });
      expect(listLibrary).not.toHaveBeenCalled();
    } finally {
      await sql.unsafe(redo);
    }
  });

  it("returns 409 while another pass holds an unexpired lease and takes over an expired one", async () => {
    await sql`INSERT INTO index_lease (id, holder, expires_at) VALUES (1, 'other', NOW() + interval '1 minute')`;
    const res = await post();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "busy" });
    expect(listLibrary).not.toHaveBeenCalled();

    // A killed pass never releases; its lease lapses on its own.
    await sql`UPDATE index_lease SET expires_at = NOW() - interval '1 second'`;
    expect((await post()).status).toBe(200);
    expect(await sql`SELECT * FROM index_lease`).toEqual([]);
  });

  it("holds a 6 minute lease during the pass", async () => {
    let lease: { holder: string; minutes: number }[] = [];
    vi.mocked(listLibrary).mockImplementationOnce(async () => {
      lease = await sql`
        SELECT holder, ROUND(EXTRACT(EPOCH FROM expires_at - NOW()) / 60)::int AS minutes FROM index_lease
      `;
      return cloud.library;
    });
    expect((await post()).status).toBe(200);
    expect(lease).toEqual([{ holder: expect.stringMatching(/^[0-9a-f-]{36}$/), minutes: 6 }]);
  });

  it("releases the lease when the cloud listing throws", async () => {
    vi.mocked(listLibrary).mockRejectedValueOnce(new Error("cloud down"));
    await expect(post()).rejects.toThrow("cloud down");
    expect(await sql`SELECT * FROM index_lease`).toEqual([]);
    expect((await post()).status).toBe(200);
  });

  it.each([[{ limit: 0 }], [{ limit: -1 }], [{ limit: 1.5 }], [{ limit: "2" }]])(
    "returns 400 for %j",
    async (body) => {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_limit" });
      expect(listLibrary).not.toHaveBeenCalled();
    },
  );

  it("treats a null JSON body as no limit", async () => {
    setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }, { id: "p2", bytes: ink(2) }])]);
    expect(await pass(null)).toMatchObject({ processed: 2, done: true });
  });

  it("indexes firmware 3 cPages and legacy pages notebooks, skipping deleted pages, trash and non-notebooks", async () => {
    const page1 = typed("project kickoff");
    setLibrary([
      notebook("nb1", [
        { id: "p1", bytes: page1 },
        { id: "p2", bytes: ink(5), deleted: true },
        { id: "p3", bytes: ink(6), blank: true },
      ]),
      notebook("nb2", [{ id: "q1", bytes: ink(7) }], { format: "pages" }),
      folder("binned", "trash"),
      notebook("nb3", [{ id: "t1", bytes: ink(9) }], { parent: "binned" }),
      notebook("nb4", [{ id: "t2", bytes: ink(11) }], { parent: "trash" }),
      { ...notebook("pdf1", [{ id: "r1", bytes: ink(13) }]), fileType: "pdf" },
    ]);

    const stats = await pass();

    expect(stats).toEqual({ processed: 2, skipped: 0, restricted: 0, unsupported: 0, failed: 0, unembedded: 3, documentsRemaining: 0, done: true });
    expect(Object.keys(await hidden()).sort()).toEqual(["nb1/p1", "nb2/q1"]);
    expect(await layers("nb1/p1")).toEqual([
      { provenance: "native", text: "project kickoff", chunks: 1, embedded: 0 },
      { provenance: "ocr", text: "handwritten groceries", chunks: 1, embedded: 0 },
    ]);
    expect(await layers("nb2/q1")).toEqual([
      { provenance: "ocr", text: "handwritten groceries", chunks: 1, embedded: 0 },
    ]);
    const [v1] = await versions("nb1/p1");
    expect(v1).toMatchObject({ sha256: sha(page1), entry_hash: sha(page1), restricted: false, blob_key: `pages/${asset("nb1/p1")}/${sha(page1)}.png` });
    expect(put).toHaveBeenCalledWith(`pages/${asset("nb1/p1")}/${sha(page1)}.png`, expect.any(Buffer), {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
    });
    const png = vi.mocked(put).mock.calls[0][1] as Buffer;
    expect([...png.subarray(1, 4)].map((c) => String.fromCharCode(c)).join("")).toBe("PNG");
    expect(rmDownloads().sort()).toEqual(["nb1/p1.rm", "nb2/q1.rm"]);
    expect(ocrPage).toHaveBeenCalledTimes(2);
  });

  it("second pass downloads nothing and reports skipped", async () => {
    setLibrary([notebook("nb1", [{ id: "p1", bytes: typed("alpha") }, { id: "p2", bytes: ink(3) }])]);
    await pass();
    vi.clearAllMocks();

    const stats = await pass();

    expect(stats).toMatchObject({ processed: 0, skipped: 2, failed: 0, done: true });
    expect(rmDownloads()).toEqual([]);
    expect(ocrPage).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("stores embeddings when available and keeps the chunk when embedding fails", async () => {
    const vector = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
    vi.mocked(embedText).mockImplementation(async (text) => (text === "alpha" ? vector : null));
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "beta", summary: "a short list" });
    setLibrary([notebook("nb1", [{ id: "p1", bytes: typed("alpha") }])]);

    expect(await pass()).toMatchObject({ processed: 1, failed: 0 });

    expect(await layers("nb1/p1")).toEqual([
      { provenance: "native", text: "alpha", chunks: 1, embedded: 1 },
      { provenance: "ocr", text: "beta", chunks: 1, embedded: 0 },
      { provenance: "vision_summary", text: "a short list", chunks: 1, embedded: 0 },
    ]);
    expect(embedText).toHaveBeenCalledWith("alpha", expect.any(AbortSignal));
  });

  it("keeps an empty OCR layer as the OCR marker without a chunk or embedding call", async () => {
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "", summary: "  " });
    setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(4) }])]);

    expect(await pass()).toMatchObject({ processed: 1 });
    expect(await layers("nb1/p1")).toEqual([{ provenance: "ocr", text: "", chunks: 0, embedded: 0 }]);
    expect(embedText).not.toHaveBeenCalled();

    vi.clearAllMocks();
    expect(await pass()).toMatchObject({ skipped: 1 });
    expect(ocrPage).not.toHaveBeenCalled();
  });

  it("does not upload a PNG when Blob is not configured", async () => {
    delete process.env.BLOB_STORE_ID;
    setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(4) }])]);

    expect(await pass()).toMatchObject({ processed: 1 });
    expect(put).not.toHaveBeenCalled();
    expect((await versions("nb1/p1"))[0].blob_key).toBeNull();
  });

  it("OCR failure stores nothing; the next pass indexes the page once with no duplicate chunks", async () => {
    vi.mocked(ocrPage).mockRejectedValueOnce(new Error("gateway timeout"));
    setLibrary([notebook("nb1", [{ id: "p1", bytes: typed("alpha") }])]);

    expect(await pass()).toMatchObject({ processed: 0, failed: 1, done: true });
    expect(await versions("nb1/p1")).toEqual([]);

    expect(await pass()).toMatchObject({ processed: 1, failed: 0 });
    expect(await pass()).toMatchObject({ skipped: 1 });
    expect(await chunkCount("nb1/p1")).toBe(2);
    expect((await layers("nb1/p1")).map((l) => [l.provenance, l.chunks])).toEqual([
      ["native", 1],
      ["ocr", 1],
    ]);
  });

  it("re-OCRs a version stored without an OCR layer, adds only missing layers and uploads the PNG", async () => {
    const bytes = typed("meeting notes");
    await seedWithoutOcr("nb1/p1", bytes, null);
    setLibrary([notebook("nb1", [{ id: "p1", bytes }])]);

    expect(await pass()).toMatchObject({ processed: 1 });

    expect(await versions("nb1/p1")).toEqual([
      expect.objectContaining({ id: "v-seed", restricted: false, blob_key: `pages/${asset("nb1/p1")}/${sha(bytes)}.png` }),
    ]);
    expect(await layers("nb1/p1")).toEqual([
      { provenance: "native", text: "meeting notes", chunks: 1, embedded: 0 },
      { provenance: "ocr", text: "handwritten groceries", chunks: 1, embedded: 0 },
    ]);
  });

  it("re-OCR keeps an existing PNG instead of uploading it again", async () => {
    const bytes = typed("meeting notes");
    await seedWithoutOcr("nb1/p1", bytes, `pages/${asset("nb1/p1")}/old.png`);
    setLibrary([notebook("nb1", [{ id: "p1", bytes }])]);

    expect(await pass()).toMatchObject({ processed: 1 });
    expect(put).not.toHaveBeenCalled();
    expect((await versions("nb1/p1"))[0].blob_key).toBe(`pages/${asset("nb1/p1")}/old.png`);
  });

  it("OCR that finds a credential on re-OCR restricts the version, deletes text and the blob", async () => {
    const bytes = typed("meeting notes");
    await seedWithoutOcr("nb1/p1", bytes, `pages/${asset("nb1/p1")}/old.png`);
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "wifi password: hunter22" });
    setLibrary([notebook("nb1", [{ id: "p1", bytes }])]);

    expect(await pass()).toMatchObject({ processed: 0, restricted: 1, failed: 0 });

    expect(del).toHaveBeenCalledWith(`pages/${asset("nb1/p1")}/old.png`);
    expect(await versions("nb1/p1")).toEqual([
      expect.objectContaining({ id: "v-seed", restricted: true, blob_key: null }),
    ]);
    expect(await layers("nb1/p1")).toEqual([]);
    expect(await chunkCount("nb1/p1")).toBe(0);
    // Only the pass-start backfill of the seeded chunk, before it was restricted.
    expect(vi.mocked(embedText).mock.calls.map(([text]) => text)).toEqual(["meeting notes"]);
    expect(put).not.toHaveBeenCalled();

    vi.clearAllMocks();
    expect(await pass()).toMatchObject({ restricted: 1 });
    expect(rmDownloads()).toEqual([]);
    expect(ocrPage).not.toHaveBeenCalled();
  });

  it("keeps blob_key when the blob delete fails and retries the delete on the next pass", async () => {
    const bytes = typed("meeting notes");
    await seedWithoutOcr("nb1/p1", bytes, `pages/${asset("nb1/p1")}/old.png`);
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "PIN: 4821" });
    vi.mocked(del).mockRejectedValueOnce(new Error("blob unavailable"));
    setLibrary([notebook("nb1", [{ id: "p1", bytes }])]);

    expect(await pass()).toMatchObject({ restricted: 1, failed: 0 });
    expect(await versions("nb1/p1")).toEqual([
      expect.objectContaining({ restricted: true, blob_key: `pages/${asset("nb1/p1")}/old.png` }),
    ]);
    expect(await layers("nb1/p1")).toEqual([]);

    vi.mocked(del).mockClear();
    expect(await pass()).toMatchObject({ restricted: 1 });
    expect(del).toHaveBeenCalledWith(`pages/${asset("nb1/p1")}/old.png`);
    expect((await versions("nb1/p1"))[0].blob_key).toBeNull();
  });

  it("restricts a page whose typed text has a credential without rendering it for OCR", async () => {
    setLibrary([notebook("nb1", [{ id: "p1", bytes: typed("Authorization: Bearer abc123def456") }])]);

    expect(await pass()).toMatchObject({ restricted: 1, processed: 0 });
    expect(ocrPage).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(await versions("nb1/p1")).toEqual([expect.objectContaining({ restricted: true, blob_key: null })]);
    expect(await layers("nb1/p1")).toEqual([]);

    vi.clearAllMocks();
    expect(await pass()).toMatchObject({ restricted: 1 });
    expect(rmDownloads()).toEqual([]);
  });

  it("hides a removed notebook only after a complete walk and unhides it when restored", async () => {
    const nb1 = notebook("nb1", [{ id: "p1", bytes: ink(1) }]);
    const nb2 = notebook("nb2", [{ id: "p1", bytes: ink(2) }]);
    setLibrary([nb1, nb2]);
    await pass();

    setLibrary([nb1]);
    expect(await pass()).toMatchObject({ done: true, skipped: 1 });
    expect(await hidden()).toEqual({ "nb1/p1": false, "nb2/p1": true });
    expect(await searchPages("groceries", 10)).toEqual([
      { notebookId: "nb1", pageId: uid("p1"), provenance: "ocr", snippet: "handwritten groceries" },
    ]);

    vi.clearAllMocks();
    setLibrary([nb1, nb2]);
    expect(await pass()).toMatchObject({ done: true, skipped: 2 });
    expect(await hidden()).toEqual({ "nb1/p1": false, "nb2/p1": false });
    expect(ocrPage).not.toHaveBeenCalled();
  });

  it("hides nothing when the listing or any notebook or page could not be read", async () => {
    const nb1 = notebook("nb1", [{ id: "p1", bytes: ink(1) }]);
    setLibrary([nb1, notebook("nb2", [{ id: "p1", bytes: ink(2) }])]);
    await pass();

    const broken: Array<[string, () => void]> = [
      ["listing dropped an entry", () => setLibrary([nb1], false)],
      ["no .content entry", () => setLibrary([nb1, notebook("nb3", [], { content: null })])],
      ["invalid .content JSON", () => setLibrary([nb1, notebook("nb3", [], { content: "{not json" })])],
      ["null .content", () => setLibrary([nb1, notebook("nb3", [], { content: "null" })])],
      [
        ".content fetch fails",
        () => {
          const nb3 = notebook("nb3", []);
          cloud.blobs.delete("content-nb3");
          setLibrary([nb1, nb3]);
        },
      ],
      [
        "page download fails",
        () => {
          const nb3 = notebook("nb3", [{ id: "x", bytes: ink(3), entryHash: "missing-blob" }]);
          cloud.blobs.delete("missing-blob");
          setLibrary([nb1, nb3]);
        },
      ],
    ];
    for (const [name, arrange] of broken) {
      arrange();
      const stats = await pass();
      expect(stats.done, name).toBe(true);
      expect((await hidden())["nb2/p1"], name).toBe(false);
    }
  });

  it("does not hide anything when the library is empty", async () => {
    setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);
    await pass();
    setLibrary([]);
    expect(await pass()).toMatchObject({ done: true });
    expect(await hidden()).toEqual({ "nb1/p1": false });
  });

  it("stops at the deadline with done=false, hides nothing, and finishes on the next POST", async () => {
    setLibrary([notebook("old", [{ id: "p1", bytes: ink(1) }])]);
    await pass();

    const realNow = Date.now.bind(Date);
    let offset = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    vi.mocked(ocrPage).mockImplementationOnce(async () => {
      offset = 241_000;
      return { ocr: "first" };
    });
    setLibrary([
      notebook("nb1", [{ id: "p1", bytes: ink(2) }]),
      notebook("nb2", [{ id: "p1", bytes: ink(3) }]),
    ]);

    expect(await pass()).toEqual({ processed: 1, skipped: 0, restricted: 0, unsupported: 0, failed: 0, unembedded: 2, documentsRemaining: 1, done: false });
    expect(await hidden()).toEqual({ "old/p1": false, "nb1/p1": false });

    offset = 0;
    expect(await pass()).toMatchObject({ processed: 1, skipped: 1, done: true });
    expect(await hidden()).toEqual({ "old/p1": true, "nb1/p1": false, "nb2/p1": false });
  });

  it("limit caps downloads per POST and repeated POSTs resume until done", async () => {
    setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }, { id: "p2", bytes: ink(2) }, { id: "p3", bytes: ink(3) }])]);

    expect(await pass({ limit: 2 })).toMatchObject({ processed: 2, documentsRemaining: 1, done: false });
    expect(await pass({ limit: 2 })).toMatchObject({ processed: 1, skipped: 2, done: true });
    expect(await pass({})).toMatchObject({ skipped: 3, done: true });
  });

  it("stores a hash mismatch under the computed hash and does not re-download it", async () => {
    const bytes = typed("mismatch page");
    setLibrary([notebook("nb1", [{ id: "p1", bytes, entryHash: "entry-hash-1" }])]);

    expect(await pass()).toMatchObject({ processed: 1 });
    expect(await versions("nb1/p1")).toEqual([
      expect.objectContaining({ sha256: sha(bytes), entry_hash: "entry-hash-1" }),
    ]);

    vi.clearAllMocks();
    expect(await pass()).toMatchObject({ skipped: 1, processed: 0 });
    expect(rmDownloads()).toEqual([]);
  });

  it("a new entry hash for known bytes is recorded as an alias without OCR", async () => {
    const clean = ink(1);
    const secret = ink(2);
    vi.mocked(ocrPage)
      .mockResolvedValueOnce({ ocr: "groceries" })
      .mockResolvedValueOnce({ ocr: "handwritten password: hunter22" });
    setLibrary([notebook("nb1", [{ id: "p1", bytes: clean }, { id: "p2", bytes: secret }])]);
    expect(await pass()).toMatchObject({ processed: 1, restricted: 1 });

    vi.clearAllMocks();
    setLibrary([
      notebook("nb1", [
        { id: "p1", bytes: clean, entryHash: "alias-1" },
        { id: "p2", bytes: secret, entryHash: "alias-2" },
      ]),
    ]);
    expect(await pass()).toMatchObject({ skipped: 1, restricted: 1, processed: 0 });
    expect(ocrPage).not.toHaveBeenCalled();
    expect(await versions("nb1/p1")).toEqual([expect.objectContaining({ entry_hash: "alias-1", restricted: false })]);
    expect(await versions("nb1/p2")).toEqual([expect.objectContaining({ entry_hash: "alias-2", restricted: true })]);

    vi.clearAllMocks();
    expect(await pass()).toMatchObject({ skipped: 1, restricted: 1 });
    expect(rmDownloads()).toEqual([]);
  });
});

describe.skipIf(!hasDatabase)("searchPages", () => {
  let sql: ReturnType<typeof postgres>;

  beforeAll(() => {
    sql = postgres(DATABASE_URL, { max: 1 });
  });

  afterAll(async () => {
    await sql.end();
  });

  beforeEach(async () => {
    await sql`TRUNCATE page_chunks, page_text_layers, page_versions, page_assets, index_lease`;
    process.env.REMARKCP_AUTH_SECRET = SECRET;
    process.env.DATABASE_URL = DATABASE_URL;
    delete process.env.BLOB_STORE_ID;
    vi.clearAllMocks();
    cloud.blobs.clear();
    vi.mocked(embedText).mockResolvedValue(null);
  });

  it("throws when DATABASE_URL is unset", async () => {
    delete process.env.DATABASE_URL;
    await expect(searchPages("x", 5)).rejects.toThrow("unconfigured");
  });

  it("returns keyword hits with a 300-character snippet and never restricted pages", async () => {
    const long = `kanban ${"x".repeat(400)}`;
    vi.mocked(ocrPage).mockImplementation(async () => ({ ocr: "board sketch" }));
    setLibrary([
      notebook("nb1", [
        { id: "p1", bytes: typed(long) },
        { id: "p2", bytes: typed("kanban token: abc123") },
      ]),
    ]);
    await pass();

    const hits = await searchPages("kanban", 10);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ notebookId: "nb1", pageId: uid("p1"), provenance: "native" });
    expect(hits[0].snippet).toHaveLength(300);
    expect(hits[0].snippet.endsWith("...")).toBe(true);
  });

  it("returns one hit per page, ranks ties by page id and honours the limit", async () => {
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "kanban board", summary: "kanban sketch" });
    setLibrary([
      notebook("nb2", [{ id: "p1", bytes: typed("kanban") }]),
      notebook("nb1", [{ id: "p1", bytes: typed("kanban") }]),
    ]);
    await pass();

    const hits = await searchPages("kanban", 10);
    expect(hits.map((h) => h.notebookId)).toEqual(["nb1", "nb2"]);
    expect((await searchPages("kanban", 1)).map((h) => h.notebookId)).toEqual(["nb1"]);
  });

  it("passes a timeout signal when embedding the query", async () => {
    await searchPages("anything", 5);
    expect(embedText).toHaveBeenCalledWith("anything", expect.any(AbortSignal));
  });

  it("returns only the latest version of a page", async () => {
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "" });
    setLibrary([notebook("nb1", [{ id: "p1", bytes: typed("draft roadmap") }])]);
    await pass();
    await sql`UPDATE page_versions SET created_at = NOW() - interval '1 day'`;
    setLibrary([notebook("nb1", [{ id: "p1", bytes: typed("final roadmap") }])]);
    await pass();

    expect((await searchPages("roadmap", 10)).map((h) => h.snippet)).toEqual(["final roadmap"]);
  });

  it("merges a vector-only hit by RRF when the query embeds", async () => {
    const vector = Array.from({ length: 1536 }, (_, i) => (i === 7 ? 1 : 0));
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "" });
    vi.mocked(embedText).mockImplementation(async (text) => (text === "groceries" ? vector : null));
    setLibrary([
      notebook("nb1", [{ id: "p1", bytes: typed("groceries") }, { id: "p2", bytes: typed("pantry") }]),
    ]);
    await pass();
    await sql`UPDATE page_chunks SET embedding = ${JSON.stringify(vector)}::vector WHERE text = 'pantry'`;

    const hits = await searchPages("groceries", 10);
    expect(hits.map((h) => h.snippet).sort()).toEqual(["groceries", "pantry"]);
    expect(hits[0].snippet).toBe("groceries");
  });
});
