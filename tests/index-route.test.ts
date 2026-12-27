import { createHash } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Document, FileEntry } from "@/lib/remarkable";
import { writeLegacyRm, writeLine, writeRm } from "./rm-write";
import { isLocalDatabase } from "./local-db-guard";

// Writes and truncates page_* tables: never run against a hosted database.
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const hasDatabase = isLocalDatabase(DATABASE_URL);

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

vi.mock("@/lib/page-index/models", async () => {
  const actual = await vi.importActual<typeof import("@/lib/page-index/models")>("@/lib/page-index/models");
  return { ...actual, ocrPage: vi.fn(), embedText: vi.fn() };
});

vi.mock("@/lib/rm/png", async () => {
  const actual = await vi.importActual<typeof import("@/lib/rm/png")>("@/lib/rm/png");
  return { ...actual, svgToPng: vi.fn(actual.svgToPng) };
});

vi.mock("@vercel/blob", () => ({
  put: vi.fn(async () => ({ url: "https://blob.invalid/x" })),
  del: vi.fn(async () => undefined),
}));

const { POST } = await import("@/app/api/index/route");
const { searchPages } = await import("@/lib/page-index/search");
const { retryBlobDeletes } = await import("@/lib/page-index");
const { RemarkableError, getFile, listLibrary } = await import("@/lib/remarkable");
const { ocrPage, embedText } = await import("@/lib/page-index/models");
const { put, del } = await import("@vercel/blob");
const { svgToPng } = await import("@/lib/rm/png");
const { NoObjectGeneratedError } = await import("ai");
const { GatewayAuthenticationError, GatewayInternalServerError, GatewayInvalidRequestError, GatewayRateLimitError } =
  await import("@ai-sdk/gateway");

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

// No such .lines version: parseRm rejects the header.
function v4(): Uint8Array {
  const bytes = Buffer.from(ink(1));
  bytes.write("version=4", bytes.indexOf("version=6"));
  return bytes;
}

function rejected(): Error {
  return new GatewayInvalidRequestError({ message: "bad image", statusCode: 400 });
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

// Parsed console.warn lines; beforeEach silences them.
const failedLogs = () => warned().filter((w) => w.event === "index_page_failed");

function warned(): Record<string, unknown>[] {
  return vi.mocked(console.warn).mock.calls.map(([line]) => JSON.parse(line as string));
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
    return sql<
      {
        id: string;
        sha256: string;
        entry_hash: string | null;
        restricted: boolean;
        unsupported: boolean;
        failures: number;
        blob_key: string | null;
      }[]
    >`
      SELECT id, sha256, entry_hash, restricted, unsupported, failures, blob_key FROM page_versions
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
    vi.spyOn(console, "warn").mockImplementation(() => {});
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

  it("holds a 2 minute lease during the pass", async () => {
    let lease: { holder: string; minutes: number }[] = [];
    vi.mocked(listLibrary).mockImplementationOnce(async () => {
      lease = await sql`
        SELECT holder, ROUND(EXTRACT(EPOCH FROM expires_at - NOW()) / 60)::int AS minutes FROM index_lease
      `;
      return cloud.library;
    });
    expect((await post()).status).toBe(200);
    expect(lease).toEqual([{ holder: expect.stringMatching(/^[0-9a-f-]{36}$/), minutes: 2 }]);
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
      { ...notebook("epub1", [{ id: "r1", bytes: ink(13) }]), fileType: "epub" },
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

  it("OCRs a firmware 2 (.lines v5) page instead of marking it unsupported", async () => {
    const bytes = writeLegacyRm(5, [[{ tool: 2, color: 0, points: [{ x: 100, y: 100 }, { x: 300, y: 300 }] }]]);
    setLibrary([notebook("nb1", [{ id: "p1", bytes }])]);

    expect(await pass()).toMatchObject({ processed: 1, unsupported: 0, failed: 0 });
    expect(ocrPage).toHaveBeenCalledTimes(1);
    expect(await versions("nb1/p1")).toEqual([
      expect.objectContaining({ sha256: sha(bytes), unsupported: false, restricted: false }),
    ]);
    expect(await layers("nb1/p1")).toEqual([
      { provenance: "ocr", text: "handwritten groceries", chunks: 1, embedded: 0 },
    ]);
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

    expect(del).toHaveBeenCalledWith(`pages/${asset("nb1/p1")}/old.png`, { abortSignal: expect.any(AbortSignal) });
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
    expect(del).toHaveBeenCalledWith(`pages/${asset("nb1/p1")}/old.png`, { abortSignal: expect.any(AbortSignal) });
    expect((await versions("nb1/p1"))[0].blob_key).toBeNull();
  });

  it("retries at most the given number of blob deletes and stops once the signal aborts", async () => {
    for (const n of [1, 2, 3]) {
      await sql`INSERT INTO page_assets (id, notebook_id) VALUES (${`nb/${n}`}, 'nb')`;
      await sql`
        INSERT INTO page_versions (id, asset_id, sha256, restricted, blob_key)
        VALUES (${`v${n}`}, ${`nb/${n}`}, 'x', true, ${`k${n}`})
      `;
    }
    const keys = async () =>
      (await sql<{ blob_key: string }[]>`SELECT blob_key FROM page_versions WHERE blob_key IS NOT NULL ORDER BY id`)
        .map((row) => row.blob_key);

    await retryBlobDeletes(sql, 2, new AbortController().signal);
    expect(vi.mocked(del).mock.calls.map(([key]) => key)).toEqual(["k1", "k2"]);
    expect(await keys()).toEqual(["k3"]);

    vi.mocked(del).mockClear();
    await retryBlobDeletes(sql, 20, AbortSignal.abort());
    expect(del).not.toHaveBeenCalled();

    // A hung delete is aborted by the signal and the key is kept for the next pass.
    const controller = new AbortController();
    vi.mocked(del).mockImplementationOnce(
      (_key, options) =>
        new Promise((_, reject) => {
          options!.abortSignal!.addEventListener("abort", () => reject(new Error("aborted")));
          controller.abort();
        }),
    );
    await retryBlobDeletes(sql, 20, controller.signal);
    expect(del).toHaveBeenCalledWith("k3", { abortSignal: controller.signal });
    expect(await keys()).toEqual(["k3"]);
  });

  it("gives up on a cloud listing that hangs past 60 seconds and releases the lease", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      vi.mocked(listLibrary).mockImplementationOnce(() => new Promise(() => {}));
      const res = post();
      const failed = expect(res).rejects.toThrow("list timeout");
      await vi.waitFor(() => expect(listLibrary).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(60_000);
      await failed;
    } finally {
      vi.useRealTimers();
    }
    expect(await sql`SELECT * FROM index_lease`).toEqual([]);
  });

  it("lets a page started just before the soft deadline use OCR and embedding time up to the hard limit", async () => {
    setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);
    vi.useFakeTimers({ toFake: ["Date"] });
    const timeouts = vi.spyOn(AbortSignal, "timeout");
    try {
      vi.mocked(listLibrary).mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 239_000);
        return cloud.library;
      });
      let ocrTimeout: unknown[] = [];
      vi.mocked(ocrPage).mockImplementationOnce(async () => {
        ocrTimeout = timeouts.mock.calls.at(-1)!;
        timeouts.mockClear();
        vi.setSystemTime(Date.now() + 45_000);
        return { ocr: "late page" };
      });
      expect(await pass()).toMatchObject({ processed: 1, failed: 0 });
      // OCR at 239 s gets its full 45 s; embeddings at 284 s get the 6 s left before 290 s.
      expect(ocrTimeout).toEqual([45_000]);
      expect(timeouts.mock.calls).toEqual([[6_000]]);
    } finally {
      timeouts.mockRestore();
      vi.useRealTimers();
    }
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

  it("limit 1 marks an unparseable page unsupported and moves on to the next page", async () => {
    setLibrary([notebook("nb1", [{ id: "p1", bytes: v4() }, { id: "p2", bytes: ink(2) }])]);

    expect(await pass({ limit: 1 })).toMatchObject({ unsupported: 1, processed: 0, failed: 0, done: false });
    expect(await versions("nb1/p1")).toEqual([
      expect.objectContaining({ sha256: sha(v4()), unsupported: true, restricted: false, blob_key: null }),
    ]);
    expect(await layers("nb1/p1")).toEqual([]);
    expect(ocrPage).not.toHaveBeenCalled();

    expect(await pass({ limit: 1 })).toMatchObject({ unsupported: 1, processed: 1, done: true });

    vi.clearAllMocks();
    expect(await pass({ limit: 1 })).toMatchObject({ unsupported: 1, skipped: 1, done: true });
    expect(rmDownloads()).toEqual([]);
  });

  it("hides a removed notebook despite a permanently failing page elsewhere", async () => {
    const gone = notebook("gone", [{ id: "p", bytes: ink(1) }]);
    const bad = notebook("bad", [{ id: "p", bytes: v4() }]);
    setLibrary([gone, bad]);
    expect(await pass()).toMatchObject({ processed: 1, unsupported: 1, failed: 0, done: true });

    setLibrary([bad]);
    expect(await pass()).toMatchObject({ unsupported: 1, failed: 0, done: true });
    expect(await hidden()).toEqual({ "gone/p": true, "bad/p": false });
    expect(await searchPages("groceries", 10)).toEqual([]);
  });

  it("marks a page too large to render unsupported without OCR", async () => {
    const points = Array.from({ length: 200_001 }, (_, i) => ({ x: i % 1000, y: i % 700 }));
    setLibrary([notebook("nb1", [{ id: "p1", bytes: writeRm({ extra: [writeLine({ tool: 2, color: 0, points })] }) }])]);

    expect(await pass()).toMatchObject({ unsupported: 1, failed: 0, done: true });
    expect(await versions("nb1/p1")).toEqual([expect.objectContaining({ unsupported: true })]);
    expect(ocrPage).not.toHaveBeenCalled();
  });

  it("marks an oversize page unsupported under its entry hash without downloading it", async () => {
    setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1), entryHash: "big-entry", size: 50 * 1024 * 1024 + 1 }])]);

    expect(await pass()).toMatchObject({ unsupported: 1, failed: 0, done: true });
    expect(rmDownloads()).toEqual([]);
    expect(await versions("nb1/p1")).toEqual([
      expect.objectContaining({ sha256: "big-entry", entry_hash: "big-entry", unsupported: true, blob_key: null }),
    ]);

    vi.clearAllMocks();
    expect(await pass()).toMatchObject({ unsupported: 1 });
    expect(rmDownloads()).toEqual([]);
  });

  it("a model rejection repeating 3 times marks the page unsupported and drops its text and PNG", async () => {
    const bytes = typed("meeting notes");
    await seedWithoutOcr("nb1/p1", bytes, `pages/${asset("nb1/p1")}/old.png`);
    vi.mocked(ocrPage)
      .mockRejectedValueOnce(rejected())
      .mockRejectedValueOnce(new NoObjectGeneratedError({ message: "schema", response: {} as never, usage: {} as never, finishReason: "stop" }))
      .mockRejectedValueOnce(rejected());
    setLibrary([notebook("nb1", [{ id: "p1", bytes }])]);

    expect(await pass()).toMatchObject({ failed: 1, unsupported: 0 });
    expect(await versions("nb1/p1")).toEqual([expect.objectContaining({ failures: 1, unsupported: false })]);
    expect(await layers("nb1/p1")).toHaveLength(1);
    expect(await pass()).toMatchObject({ failed: 1, unsupported: 0 });
    expect(del).not.toHaveBeenCalled();

    expect(await pass()).toMatchObject({ failed: 0, unsupported: 1, done: true });
    expect(await versions("nb1/p1")).toEqual([
      expect.objectContaining({ failures: 3, unsupported: true, blob_key: null }),
    ]);
    expect(del).toHaveBeenCalledWith(`pages/${asset("nb1/p1")}/old.png`, { abortSignal: expect.any(AbortSignal) });
    expect(await layers("nb1/p1")).toEqual([]);

    vi.clearAllMocks();
    expect(await pass()).toMatchObject({ unsupported: 1 });
    expect(rmDownloads()).toEqual([]);
  });

  it("a model rejection followed by success indexes the page", async () => {
    vi.mocked(ocrPage).mockRejectedValueOnce(rejected());
    setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);

    expect(await pass()).toMatchObject({ failed: 1 });
    expect(await pass()).toMatchObject({ processed: 1, failed: 0 });
    expect(await versions("nb1/p1")).toEqual([expect.objectContaining({ failures: 1, unsupported: false })]);
    expect(await layers("nb1/p1")).toEqual([
      { provenance: "ocr", text: "handwritten groceries", chunks: 1, embedded: 0 },
    ]);
  });

  it("transient model and render errors are never counted toward unsupported", async () => {
    vi.mocked(ocrPage).mockRejectedValue(new GatewayInternalServerError({ statusCode: 503 }));
    setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);
    for (let i = 0; i < 4; i++) expect(await pass()).toMatchObject({ failed: 1, unsupported: 0 });
    expect(await versions("nb1/p1")).toEqual([]);

    vi.mocked(svgToPng).mockRejectedValue(new Error("wasm failed"));
    try {
      for (let i = 0; i < 4; i++) expect(await pass()).toMatchObject({ failed: 1, unsupported: 0 });
    } finally {
      vi.mocked(svgToPng).mockReset();
    }
    expect(await versions("nb1/p1")).toEqual([]);
    expect(failedLogs().slice(4).map((w) => w.reason)).toEqual(Array(4).fill("render"));
  });

  it("does not count Blob or database failures while storing a page", async () => {
    setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);
    vi.mocked(put).mockRejectedValue(new Error("blob outage"));
    for (let i = 0; i < 4; i++) expect(await pass()).toMatchObject({ failed: 1, unsupported: 0 });
    expect(await versions("nb1/p1")).toEqual([expect.objectContaining({ failures: 0, unsupported: false })]);
    expect(failedLogs().map((w) => w.reason)).toEqual(Array(4).fill("storage"));

    vi.mocked(put).mockResolvedValue({ url: "https://blob.invalid/x" } as Awaited<ReturnType<typeof put>>);
    expect(await pass()).toMatchObject({ processed: 1, failed: 0 });
  });

  it("gateway auth and rate-limit errors never mark pages unsupported or block a later index", async () => {
    vi.mocked(ocrPage)
      .mockRejectedValueOnce(new GatewayAuthenticationError())
      .mockRejectedValueOnce(new GatewayAuthenticationError())
      .mockRejectedValueOnce(new GatewayRateLimitError())
      .mockRejectedValueOnce(new GatewayAuthenticationError());
    setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);
    for (let i = 0; i < 4; i++) expect(await pass()).toMatchObject({ failed: 1, unsupported: 0, done: true });
    expect(await versions("nb1/p1")).toEqual([]);

    expect(await pass()).toMatchObject({ processed: 1, failed: 0 });
    expect(await layers("nb1/p1")).toEqual([
      { provenance: "ocr", text: "handwritten groceries", chunks: 1, embedded: 0 },
    ]);
  });

  it("known unsupported bytes under a new entry hash are recorded as an alias", async () => {
    const bytes = v4();
    setLibrary([notebook("nb1", [{ id: "p1", bytes }])]);
    await pass();

    setLibrary([notebook("nb1", [{ id: "p1", bytes, entryHash: "alias-1" }])]);
    expect(await pass()).toMatchObject({ unsupported: 1 });
    expect(await versions("nb1/p1")).toEqual([expect.objectContaining({ entry_hash: "alias-1", unsupported: true })]);

    vi.clearAllMocks();
    expect(await pass()).toMatchObject({ unsupported: 1 });
    expect(rmDownloads()).toEqual([]);
  });

  it("logs one line per page marked unsupported or restricted, with ids, hashes, sizes and codes only", async () => {
    const pages = {
      v4: v4(),
      junk: new TextEncoder().encode("password: hunter22 is not an rm file"),
      big: ink(3),
      cred: typed("wifi password: hunter22"),
      ocrCred: ink(5),
      rejected: ink(6),
    };
    // Two earlier model rejections: the next one marks the page unsupported.
    const sixth = asset("nb1/p6");
    await sql`INSERT INTO page_assets (id, notebook_id) VALUES (${sixth}, 'nb1')`;
    await sql`INSERT INTO page_versions (id, asset_id, sha256, failures) VALUES ('v6', ${sixth}, ${sha(pages.rejected)}, 2)`;
    vi.mocked(ocrPage)
      .mockResolvedValueOnce({ ocr: "handwritten password: hunter22" })
      .mockRejectedValueOnce(rejected());
    const library = (aliases: boolean) =>
      notebook("nb1", [
        { id: "p1", bytes: pages.v4, ...(aliases ? { entryHash: "alias-v4" } : {}) },
        { id: "p2", bytes: pages.junk },
        { id: "p3", bytes: pages.big, entryHash: "big-entry", size: 50 * 1024 * 1024 + 1 },
        { id: "p4", bytes: pages.cred, ...(aliases ? { entryHash: "alias-cred" } : {}) },
        { id: "p5", bytes: pages.ocrCred },
        { id: "p6", bytes: pages.rejected },
      ]);
    setLibrary([library(false)]);

    expect(await pass()).toMatchObject({ unsupported: 4, restricted: 2, processed: 0, failed: 0 });
    const line = (page: string, outcome: string, reason: string, bytes: Uint8Array, extra = {}) => ({
      event: "index_page_marked",
      outcome,
      reason,
      assetId: asset(`nb1/${page}`),
      entryHash: sha(bytes),
      size: bytes.length,
      sha256: sha(bytes),
      bytes: bytes.length,
      ...extra,
    });
    expect(warned()).toEqual([
      line("p1", "unsupported", "rm_error", pages.v4, { error: "unavailable", rmVersion: 4 }),
      line("p2", "unsupported", "rm_error", pages.junk, { error: "unavailable", rmVersion: null }),
      {
        event: "index_page_marked",
        outcome: "unsupported",
        reason: "oversize",
        assetId: asset("nb1/p3"),
        entryHash: "big-entry",
        size: 50 * 1024 * 1024 + 1,
      },
      line("p4", "restricted", "credentials", pages.cred),
      line("p5", "restricted", "ocr_credentials", pages.ocrCred),
      line("p6", "unsupported", "model_rejected", pages.rejected),
    ]);

    // Known bytes under a new entry hash: alias recorded and logged again.
    vi.mocked(console.warn).mockClear();
    setLibrary([library(true)]);
    expect(await pass()).toMatchObject({ unsupported: 4, restricted: 2, failed: 0 });
    expect(warned()).toEqual([
      { ...line("p1", "unsupported", "known_unsupported", pages.v4), entryHash: "alias-v4" },
      { ...line("p4", "restricted", "known_restricted", pages.cred), entryHash: "alias-cred" },
    ]);
    expect(vi.mocked(console.warn).mock.calls.flat().join("\n")).not.toMatch(/hunter22|password/);

    // Nothing new is marked once every version is known.
    vi.mocked(console.warn).mockClear();
    expect(await pass()).toMatchObject({ unsupported: 4, restricted: 2 });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("skips page ids that are not UUIDs", async () => {
    const nb = notebook("nb1", [], { content: JSON.stringify({ pages: ["../../evil"] }) });
    const bytes = ink(1);
    cloud.blobs.set(sha(bytes), bytes);
    nb.files.push({ id: "nb1/../../evil.rm", hash: sha(bytes), size: bytes.length });
    setLibrary([nb]);

    expect(await pass()).toMatchObject({ processed: 0, failed: 0, done: true });
    expect(getFile).toHaveBeenCalledTimes(1);
    expect(await hidden()).toEqual({});
  });

  it("abandons a page download that hangs past 30 seconds", async () => {
    setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      vi.mocked(getFile)
        .mockImplementationOnce(async (entry) => cloud.blobs.get(entry.hash)!)
        .mockImplementationOnce(() => new Promise(() => {}));
      const res = post();
      await vi.waitFor(() => expect(rmDownloads()).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(29_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await (await res).json()).toMatchObject({ failed: 1, done: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives embeddings their own signal, separate from OCR", async () => {
    setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);
    await pass();
    const ocrSignal = vi.mocked(ocrPage).mock.calls[0][1];
    const embedSignal = vi.mocked(embedText).mock.calls[0][1];
    expect(ocrSignal).toBeInstanceOf(AbortSignal);
    expect(embedSignal).toBeInstanceOf(AbortSignal);
    expect(embedSignal).not.toBe(ocrSignal);
  });

  it("backfills and counts only chunks of current versions of visible pages", async () => {
    setLibrary([notebook("nb1", [{ id: "p1", bytes: typed("alpha") }]), notebook("nb2", [{ id: "p1", bytes: ink(1) }])]);
    expect(await pass()).toMatchObject({ processed: 2, unembedded: 3 });

    // nb1/p1 gets new bytes (old version is stale); nb2 is deleted (hidden).
    setLibrary([notebook("nb1", [{ id: "p1", bytes: typed("beta") }])]);
    expect(await pass()).toMatchObject({ processed: 1, unembedded: 2 });

    // Nothing new to index, so every embedText call is the backfill.
    vi.mocked(embedText).mockClear();
    expect(await pass()).toMatchObject({ skipped: 1, unembedded: 2 });
    expect(vi.mocked(embedText).mock.calls.map(([text]) => text).sort()).toEqual(["beta", "handwritten groceries"]);
  });

  it("backfills missing embeddings at the start of the next pass and reports the rest", async () => {
    setLibrary([notebook("nb1", [{ id: "p1", bytes: typed("alpha") }])]);
    expect(await pass()).toMatchObject({ processed: 1, unembedded: 2 });

    const vector = Array.from({ length: 1536 }, (_, i) => (i === 3 ? 1 : 0));
    vi.mocked(embedText).mockImplementation(async (text) => (text === "alpha" ? vector : null));
    expect(await pass()).toMatchObject({ skipped: 1, unembedded: 1 });
    expect(await layers("nb1/p1")).toEqual([
      { provenance: "native", text: "alpha", chunks: 1, embedded: 1 },
      { provenance: "ocr", text: "handwritten groceries", chunks: 1, embedded: 0 },
    ]);
  });

  it("stops the backfill when its time budget runs out", async () => {
    setLibrary([notebook("nb1", [{ id: "p1", bytes: typed("alpha") }])]);
    await pass();
    vi.mocked(embedText).mockClear();
    // The first embedding call runs until the backfill budget aborts it.
    vi.mocked(embedText).mockImplementation(async (_text, signal) => {
      await new Promise((resolve) => signal!.addEventListener("abort", resolve));
      return null;
    });
    const realNow = Date.now.bind(Date);
    // Read 1 sets the deadline, read 2 is the blob-retry budget, read 3 sizes the backfill budget at about 200 ms.
    vi.spyOn(Date, "now")
      .mockImplementationOnce(realNow)
      .mockImplementationOnce(realNow)
      .mockImplementationOnce(() => realNow() + 239_800)
      .mockImplementation(() => realNow() + 241_000);

    expect(await pass()).toMatchObject({ unembedded: 2 });
    expect(embedText).toHaveBeenCalledTimes(1);
  });

  it("serves the current text after an A->B->A edit", async () => {
    const a = typed("alpha plan");
    const b = typed("bravo plan");
    vi.mocked(ocrPage).mockResolvedValue({ ocr: "" });
    setLibrary([notebook("nb1", [{ id: "p1", bytes: a }])]);
    await pass();
    setLibrary([notebook("nb1", [{ id: "p1", bytes: b }])]);
    await pass();
    expect((await searchPages("plan", 10)).map((h) => h.snippet)).toEqual(["bravo plan"]);

    setLibrary([notebook("nb1", [{ id: "p1", bytes: a }])]);
    expect(await pass()).toMatchObject({ skipped: 1, processed: 0 });
    expect((await searchPages("plan", 10)).map((h) => h.snippet)).toEqual(["alpha plan"]);
  });
  describe("failed pages", () => {
    const lose = (bytes: Uint8Array) => cloud.blobs.delete(sha(bytes));
    // The next pass reads .content first, then the .rm: the .rm download fails.
    const failNextRm = (err: unknown) =>
      vi
        .mocked(getFile)
        .mockImplementationOnce(async (entry) => cloud.blobs.get(entry.hash)!)
        .mockRejectedValueOnce(err);

    it("logs why a page failed, counts each attempt, and after 3 marks it unsupported so a limited pass moves on", async () => {
      const bad = ink(1);
      setLibrary([notebook("nb1", [{ id: "p1", bytes: bad }, { id: "p2", bytes: ink(2) }])]);
      lose(bad);

      for (const n of [1, 2]) {
        expect(await pass({ limit: 1 })).toMatchObject({ failed: 1, processed: 0, done: false });
        expect(await versions("nb1/p1")).toEqual([expect.objectContaining({ failures: n, unsupported: false })]);
      }
      expect(failedLogs()).toEqual(
        Array(2).fill({ event: "index_page_failed", reason: "error", error: "Error", assetId: asset("nb1/p1"), entryHash: sha(bad) }),
      );

      // third failure: unsupported, and the limit is no longer used up by it
      expect(await pass({ limit: 1 })).toMatchObject({ failed: 1, processed: 0 });
      expect(await versions("nb1/p1")).toEqual([expect.objectContaining({ failures: 3, unsupported: true })]);
      vi.mocked(ocrPage).mockResolvedValue({ ocr: "second page" });
      expect(await pass({ limit: 1 })).toMatchObject({ unsupported: 1, processed: 1, failed: 0, done: true });
      expect(failedLogs()).toHaveLength(3);
      expect((await searchPages("second", 5)).map((h) => h.pageId)).toEqual([uid("p2")]);
    });

    it("a page that fails and then succeeds becomes the current, searchable version", async () => {
      const bytes = ink(1);
      setLibrary([notebook("nb1", [{ id: "p1", bytes }])]);
      failNextRm(new Error("socket hang up"));
      vi.mocked(ocrPage).mockResolvedValue({ ocr: "late success" });

      expect(await pass()).toMatchObject({ failed: 1 });
      expect(await pass()).toMatchObject({ processed: 1, failed: 0 });
      const [row] = await versions("nb1/p1");
      expect(row).toMatchObject({ failures: 1, unsupported: false });
      const [asset1] = await sql`SELECT current_version_id FROM page_assets WHERE id = ${asset("nb1/p1")}`;
      expect(asset1.current_version_id).toBe(row.id);
      expect((await searchPages("late", 5)).map((h) => h.pageId)).toEqual([uid("p1")]);
    });

    it("keeps an edited page's earlier text searchable through one failed attempt", async () => {
      const before = ink(1);
      setLibrary([notebook("nb1", [{ id: "p1", bytes: before }])]);
      vi.mocked(ocrPage).mockResolvedValue({ ocr: "original roadmap" });
      expect(await pass()).toMatchObject({ processed: 1 });

      setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(2) }])]);
      failNextRm(new Error("socket hang up"));
      expect(await pass()).toMatchObject({ failed: 1 });
      expect((await searchPages("roadmap", 5)).map((h) => h.snippet)).toEqual(["original roadmap"]);
      expect(await versions("nb1/p1")).toHaveLength(2);

      // an unsupported page stops showing stale text
      for (let i = 0; i < 2; i++) {
        failNextRm(new Error("socket hang up"));
        await pass();
      }
      expect(await searchPages("roadmap", 5)).toEqual([]);
    });

    it("does not count cloud errors, download timeouts or non-rejecting model errors, but logs them", async () => {
      setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);
      failNextRm(new RemarkableError("unavailable", 503));
      expect(await pass()).toMatchObject({ failed: 1 });
      failNextRm(new Error("truncated download"));
      expect(await pass()).toMatchObject({ failed: 1 });
      vi.mocked(ocrPage).mockRejectedValueOnce(new GatewayInternalServerError({ statusCode: 503 }));
      expect(await pass()).toMatchObject({ failed: 1 });
      vi.mocked(ocrPage).mockRejectedValueOnce(5);
      expect(await pass()).toMatchObject({ failed: 1 });

      expect(await versions("nb1/p1")).toEqual([]);
      expect(failedLogs().map((w) => [w.reason, w.error])).toEqual([
        ["cloud", "RemarkableError"],
        ["download", "Error"],
        ["model_error", "GatewayInternalServerError"],
        ["model_error", "unknown"],
      ]);
    });

    it("counts a model rejection once and logs it", async () => {
      setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);
      vi.mocked(ocrPage).mockRejectedValueOnce(rejected());
      expect(await pass()).toMatchObject({ failed: 1 });
      expect(await versions("nb1/p1")).toEqual([expect.objectContaining({ failures: 1 })]);
      expect(failedLogs()).toEqual([expect.objectContaining({ reason: "model_rejected", error: "GatewayInvalidRequestError" })]);
    });

    it("never logs page content or error messages", async () => {
      const bytes = ink(1);
      setLibrary([notebook("nb1", [{ id: "p1", bytes }])]);
      failNextRm(new Error("secret page text"));
      await pass();
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("secret page text");
    });
  });

  describe("lease", () => {
    const stealLease = () => sql`UPDATE index_lease SET holder = 'other'`;

    it("is checked after the listing and before hiding, so a pass that lost it does not hide pages", async () => {
      setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);
      await pass();
      setLibrary([]);
      vi.mocked(listLibrary).mockImplementationOnce(async () => {
        await stealLease();
        return cloud.library;
      });
      expect((await post()).status).toBe(409);
      expect(await hidden()).toEqual({ "nb1/p1": false });

      await sql`TRUNCATE index_lease`;
      setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);
      vi.mocked(getFile).mockImplementationOnce(async () => {
        await stealLease();
        throw new Error("content gone");
      });
      expect((await post()).status).toBe(409);
      expect(await hidden()).toEqual({ "nb1/p1": false });
    });

    it("is checked before OCR and is not counted as a page failure", async () => {
      setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);
      const real = vi.mocked(svgToPng).getMockImplementation()!;
      vi.mocked(svgToPng).mockImplementationOnce(async (svg) => {
        await stealLease();
        return real(svg);
      });
      expect((await post()).status).toBe(409);
      expect(ocrPage).not.toHaveBeenCalled();
      expect(await versions("nb1/p1")).toEqual([]);
      expect(failedLogs()).toEqual([]);
    });

    it("is checked before the pass finishes, after the last page", async () => {
      setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);
      vi.mocked(ocrPage).mockImplementation(async () => {
        await stealLease();
        return { ocr: "x" };
      });
      expect((await post()).status).toBe(409);
      expect(await sql`SELECT holder FROM index_lease`).toEqual([{ holder: "other" }]);
      expect(await hidden()).toEqual({ "nb1/p1": false });
    });

    const expiresIn = async () =>
      (await sql<{ s: number }[]>`SELECT EXTRACT(EPOCH FROM expires_at - NOW())::float AS s FROM index_lease`)[0]?.s;

    it("is renewed before every page, so a long pass stays held and a killed one lapses within 2 minutes", async () => {
      setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }, { id: "p2", bytes: ink(2) }])]);
      const seen: number[] = [];
      vi.mocked(ocrPage).mockImplementation(async () => {
        seen.push(await expiresIn());
        // pretend this page took long: only 10 s are left on the lease
        await sql`UPDATE index_lease SET expires_at = NOW() + interval '10 seconds'`;
        return { ocr: "x" };
      });
      expect(await pass()).toMatchObject({ processed: 2 });
      // page 2 started with a fresh lease, not the 10 s the first page left
      expect(seen[0]).toBeGreaterThan(100);
      expect(seen[1]).toBeGreaterThan(100);
      expect(seen[1]).toBeLessThanOrEqual(120);
      expect(await sql`SELECT * FROM index_lease`).toEqual([]);
    });

    it("never overlaps a live pass: a second call is busy while the first is mid-page", async () => {
      setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }])]);
      let during = 0;
      vi.mocked(ocrPage).mockImplementation(async () => {
        during = (await post()).status;
        return { ocr: "x" };
      });
      expect(await pass()).toMatchObject({ processed: 1 });
      expect(during).toBe(409);
    });

    it("stops with 409 busy when the lease was lost, leaving the new holder's lease alone", async () => {
      setLibrary([notebook("nb1", [{ id: "p1", bytes: ink(1) }, { id: "p2", bytes: ink(2) }])]);
      vi.mocked(ocrPage).mockImplementation(async () => {
        await sql`UPDATE index_lease SET holder = 'other'`;
        return { ocr: "x" };
      });
      const res = await post();
      expect([res.status, await res.json()]).toEqual([409, { error: "busy" }]);
      expect(vi.mocked(ocrPage)).toHaveBeenCalledTimes(1);
      expect(await sql`SELECT holder FROM index_lease`).toEqual([{ holder: "other" }]);
    });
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
