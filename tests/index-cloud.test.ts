import { createHash } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeCloud } from "./fake-cloud";
import { writeLine, writeRm } from "./rm-write";
import { isLocalDatabase } from "./local-db-guard";

// Writes and truncates page_* tables: never run against a hosted database.
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const hasDatabase = isLocalDatabase(DATABASE_URL);

vi.mock("@/lib/page-index/models", async () => {
  const actual = await vi.importActual<typeof import("@/lib/page-index/models")>("@/lib/page-index/models");
  return { ...actual, ocrPage: vi.fn(async () => ({ ocr: "handwritten groceries" })), embedText: vi.fn(async () => null) };
});

const { POST } = await import("@/app/api/index/route");
const { renderPage, resetRemarkableClient } = await import("@/lib/remarkable");

const NOTEBOOK = "aaaaaaaa-0000-4000-8000-000000000001";
const PAGE = "bbbbbbbb-0000-4000-8000-000000000001";
const RM = writeRm({ extra: [writeLine({ tool: 2, color: 0, points: [{ x: 0, y: 0 }, { x: 5, y: 5 }] })] });

// The real listing and download over a cloud shaped like reMarkable's, unlike
// index-route.test.ts which mocks them: indexing must read the same bytes render_page does.
describe.skipIf(!hasDatabase)("POST /api/index against the cloud protocol", () => {
  let sql: ReturnType<typeof postgres>;

  beforeAll(() => {
    sql = postgres(DATABASE_URL, { max: 2 });
  });

  afterAll(async () => {
    await sql.end();
  });

  beforeEach(async () => {
    await sql`TRUNCATE page_chunks, page_text_layers, page_versions, page_assets, index_lease`;
    process.env.REMARKCP_AUTH_SECRET = "test-secret";
    process.env.REMARKABLE_TOKEN = "device-token";
    process.env.DATABASE_URL = DATABASE_URL;
    delete process.env.BLOB_STORE_ID;
    resetRemarkableClient();
  });

  it.each(["3", "4"] as const)("indexes a firmware 3 notebook page from a schema %s index", async (schema) => {
    const cloud = fakeCloud(
      [
        {
          id: NOTEBOOK,
          schema,
          meta: { visibleName: "Notes", type: "DocumentType", parent: "" },
          files: {
            [`${NOTEBOOK}.content`]: JSON.stringify({ cPages: { pages: [{ id: PAGE, idx: { value: "ba" } }] } }),
            [`${NOTEBOOK}/${PAGE}.rm`]: RM,
          },
        },
      ],
      { rootSchema: schema },
    );

    const res = await POST(
      new Request("http://localhost/api/index", {
        method: "POST",
        headers: { authorization: "Bearer test-secret" },
        body: JSON.stringify({ limit: 1 }),
      }),
    );

    expect(await res.json()).toMatchObject({ processed: 1, unsupported: 0, restricted: 0, failed: 0, done: true });
    const rmGets = cloud.requests.filter((r) => r.headers.get("rm-filename") === `${NOTEBOOK}/${PAGE}.rm`);
    expect(rmGets).toHaveLength(1);
    const sha256 = createHash("sha256").update(RM).digest("hex");
    expect(rmGets[0].url).toMatch(new RegExp(`/${sha256}$`));
    expect(await sql`SELECT asset_id, sha256, unsupported, restricted FROM page_versions`).toEqual([
      { asset_id: `${NOTEBOOK}/${PAGE}`, sha256, unsupported: false, restricted: false },
    ]);
    expect((await renderPage(NOTEBOOK, 1)).png.length).toBeGreaterThan(0);
  });
});
