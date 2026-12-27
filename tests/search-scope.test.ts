import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertLocalDatabase } from "./local-db-guard";

vi.mock("@/lib/page-index/models", async () => {
  const actual = await vi.importActual<typeof import("@/lib/page-index/models")>("@/lib/page-index/models");
  return { ...actual, embedText: vi.fn(async () => null) };
});

assertLocalDatabase();
const { getSql } = await import("@/lib/page-index");
const { searchPages } = await import("@/lib/page-index/search");


async function clean() {
  const sql = getSql()!;
  const like = "scope-nb-%";
  await sql`DELETE FROM page_chunks WHERE id LIKE ${like}`;
  await sql`DELETE FROM page_text_layers WHERE id LIKE ${like}`;
  await sql`UPDATE page_assets SET current_version_id = NULL WHERE notebook_id LIKE ${like}`;
  await sql`DELETE FROM page_versions WHERE id LIKE ${like}`;
  await sql`DELETE FROM page_assets WHERE notebook_id LIKE ${like}`;
}

async function page(notebook: string, text: string) {
  const sql = getSql()!;
  const asset = `${notebook}/page`;
  await sql`INSERT INTO page_assets (id, notebook_id) VALUES (${asset}, ${notebook})`;
  await sql`INSERT INTO page_versions (id, asset_id, sha256) VALUES (${notebook}, ${asset}, ${notebook})`;
  await sql`UPDATE page_assets SET current_version_id = ${notebook} WHERE id = ${asset}`;
  await sql`INSERT INTO page_text_layers (id, version_id, provenance, text) VALUES (${notebook}, ${notebook}, 'native', ${text})`;
  await sql`INSERT INTO page_chunks (id, version_id, layer_id, text, tsvector)
            VALUES (${notebook}, ${notebook}, ${notebook}, ${text}, to_tsvector('english', ${text}))`;
}

beforeEach(async () => {
  await clean();
  // The out of scope page ranks best, so a post filter with a small limit would return nothing.
  await page("scope-nb-out", "plan plan plan plan");
  await page("scope-nb-in", "plan");
  await page("scope-nb-in2", "plan plan");
});

afterEach(clean);

describe("searchPages notebookIds", () => {
  it("ranks the whole library without a filter", async () => {
    const hits = await searchPages("plan", 10);
    expect(hits.map((h) => h.notebookId)).toEqual(["scope-nb-out", "scope-nb-in2", "scope-nb-in"]);
  });

  it("filters inside the query before the limit, so nothing out of scope is ranked or starves the result", async () => {
    const hits = await searchPages("plan", 1, ["scope-nb-in", "scope-nb-in2"]);
    expect(hits.map((h) => h.notebookId)).toEqual(["scope-nb-in2"]);
    const two = await searchPages("plan", 10, ["scope-nb-in", "scope-nb-in2"]);
    expect(two.map((h) => h.notebookId)).toEqual(["scope-nb-in2", "scope-nb-in"]);
  });

  it("an empty id list matches nothing", async () => {
    expect(await searchPages("plan", 10, [])).toEqual([]);
  });
});
