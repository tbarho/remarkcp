import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDocument, resetRemarkableClient } from "@/lib/remarkable";
import { fakeCloud } from "./fake-cloud";
import { writeLegacyRm, writeRm } from "./rm-write";
import { assertLocalDatabase } from "./local-db-guard";

vi.mock("@/lib/page-index", async (orig) => {
  const actual = await orig<typeof import("@/lib/page-index")>();
  return { ...actual, storedOcr: vi.fn(actual.storedOcr) };
});
vi.mock("@/lib/page-index/models", async (orig) => ({
  ...(await orig<typeof import("@/lib/page-index/models")>()),
  transcribePage: vi.fn(),
  ocrPage: vi.fn(),
  embedText: vi.fn(async () => null),
}));

vi.mock("@vercel/blob", () => ({
  put: vi.fn(async () => ({ url: "https://blob.invalid/x" })),
  del: vi.fn(async () => undefined),
}));

const { POST } = await import("@/app/api/index/route");
const { getSql, putLayers, putVersion, restrictVersion, storedOcr } = await import("@/lib/page-index");
const { transcribePage, ocrPage, embedText } = await import("@/lib/page-index/models");

const DOC = "90000000-0000-0000-0000-000000000000";
const pageId = (i: number) => `910000${i.toString().padStart(2, "0")}-0000-0000-0000-000000000000`;
const asset = (i: number) => `${DOC}/${pageId(i)}`;
assertLocalDatabase();
const sql = getSql()!;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const ink = writeLegacyRm(5, [[{ tool: 2, color: 0, points: [{ x: 100, y: 100 }, { x: 160, y: 140 }] }]]);
const inkEdited = writeLegacyRm(5, [[{ tool: 2, color: 0, points: [{ x: 300, y: 300 }, { x: 360, y: 340 }] }]]);
const typed = writeRm({ paragraphs: [{ text: "Typed line" }] });

// Notebook whose page i has .rm bytes rm[i] (no .rm file when missing).
function seed(rm: (Uint8Array | undefined)[]) {
  const files: Record<string, string | Uint8Array> = {
    [`${DOC}.content`]: JSON.stringify({
      fileType: "notebook",
      cPages: { pages: rm.map((_, i) => ({ id: pageId(i), idx: { value: String(i).padStart(3, "a") } })) },
    }),
  };
  rm.forEach((bytes, i) => {
    if (bytes) files[`${DOC}/${pageId(i)}.rm`] = bytes;
  });
  fakeCloud([{ id: DOC, meta: { visibleName: "Journal", type: "DocumentType", parent: "" }, files }]);
}

// What /api/index stores for a notebook page: a version keyed by the .rm hash with an ocr layer.
async function indexed(i: number, bytes: Uint8Array, ocr: string) {
  const ref = { assetId: asset(i), notebookId: DOC, sha256: sha(bytes), entryHash: sha(bytes) };
  await putLayers(sql, await putVersion(sql, ref, null), [{ provenance: "ocr", text: ocr, embedding: null }]);
}

const pages = async (range?: string) =>
  (await readDocument(DOC, range)).pages.map(({ page, text, source }) => ({ page, text, source }));
const counts = async () =>
  (await sql<{ v: number; l: number }[]>`
    SELECT (SELECT COUNT(*) FROM page_versions)::int AS v, (SELECT COUNT(*) FROM page_text_layers)::int AS l`)[0];

beforeEach(async () => {
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  resetRemarkableClient();
  vi.clearAllMocks();
  await sql`TRUNCATE page_chunks, page_text_layers, page_versions, page_assets`;
});

afterEach(() => {
  resetRemarkableClient();
  delete process.env.REMARKABLE_TOKEN;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  delete process.env.REMARKCP_AUTH_SECRET;
  vi.restoreAllMocks();
});

describe("read_document notebook handwriting from the page index", () => {
  it("returns indexed OCR with source ocr in one lookup, and leaves unindexed pages empty", async () => {
    await indexed(0, ink, "handwritten words");
    seed([ink, inkEdited, undefined]);
    const before = await counts();

    expect(await pages()).toEqual([
      { page: 1, text: "handwritten words", source: "ocr" },
      { page: 2, text: "", source: undefined },
      { page: 3, text: "", source: undefined },
    ]);
    expect(storedOcr).toHaveBeenCalledTimes(1);
    // read only: no model call, nothing written
    expect(transcribePage).not.toHaveBeenCalled();
    expect(ocrPage).not.toHaveBeenCalled();
    expect(embedText).not.toHaveBeenCalled();
    expect(await counts()).toEqual(before);
  });

  it("joins typed text and OCR text, typed first", async () => {
    await indexed(0, typed, "ink words");
    seed([typed]);
    expect(await pages()).toEqual([{ page: 1, text: "Typed line\nink words", source: "ocr" }]);
  });

  it("returns typed text only when the OCR layer is empty", async () => {
    await indexed(0, typed, "");
    seed([typed]);
    expect(await pages()).toEqual([{ page: 1, text: "Typed line", source: undefined }]);
  });

  it("does not return stale OCR for a page edited since it was indexed", async () => {
    await indexed(0, ink, "old words");
    seed([inkEdited]);
    expect(await pages()).toEqual([{ page: 1, text: "", source: undefined }]);
  });

  it("returns no index text for a restricted version, even with a leftover layer", async () => {
    const ref = { assetId: asset(0), notebookId: DOC, sha256: sha(ink), entryHash: sha(ink) };
    await restrictVersion(sql, ref);
    const [{ id }] = await sql<{ id: string }[]>`SELECT id FROM page_versions WHERE asset_id = ${asset(0)}`;
    await sql`INSERT INTO page_text_layers (id, version_id, provenance, text)
      VALUES (${"leftover"}, ${id}, 'ocr', 'secret words')`;
    seed([ink]);
    expect(await pages()).toEqual([{ page: 1, text: "", source: undefined }]);
  });

  it("only looks up the selected pages", async () => {
    await indexed(1, ink, "second page");
    seed([typed, ink]);
    expect(await pages("2")).toEqual([{ page: 2, text: "second page", source: "ocr" }]);
    expect(storedOcr).toHaveBeenCalledTimes(1);
  });

  it("returns typed text without a database", async () => {
    vi.stubEnv("DATABASE_URL", "");
    seed([typed]);
    expect(await pages()).toEqual([{ page: 1, text: "Typed line", source: undefined }]);
    expect(storedOcr).not.toHaveBeenCalled();
  });

  it("returns typed text and logs only the error name when the lookup fails", async () => {
    await indexed(0, typed, "ink words");
    vi.mocked(storedOcr).mockRejectedValueOnce(Object.assign(new Error("relation missing: ink words"), { name: "PostgresError" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    seed([typed]);
    const doc = await readDocument(DOC);
    expect(doc.pages.map(({ text, source }) => ({ text, source }))).toEqual([{ text: "Typed line", source: undefined }]);
    expect(doc.message).toBe("some pages could not be OCRed");
    expect(warn.mock.calls).toEqual([["read_document: stored ocr lookup failed", "PostgresError"]]);
  });

  it("logs unknown for a non-Error rejection", async () => {
    vi.mocked(storedOcr).mockRejectedValueOnce("boom");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    seed([typed]);
    expect(await pages()).toEqual([{ page: 1, text: "Typed line", source: undefined }]);
    expect(warn.mock.calls).toEqual([["read_document: stored ocr lookup failed", "unknown"]]);
  });

  it("returns typed text when the page index schema is missing", async () => {
    await sql`ALTER TABLE page_text_layers RENAME TO page_text_layers_away`;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      seed([typed]);
      expect(await pages()).toEqual([{ page: 1, text: "Typed line", source: undefined }]);
    } finally {
      await sql`ALTER TABLE page_text_layers_away RENAME TO page_text_layers`;
    }
    expect(warn.mock.calls).toEqual([["read_document: stored ocr lookup failed", "PostgresError"]]);
  });

  it("reports a failed lookup as unknown, not blank, for a page with only ink", async () => {
    vi.mocked(storedOcr).mockRejectedValueOnce(new Error("down"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    seed([ink]);
    const doc = await readDocument(DOC);
    expect(doc.pages.map(({ text }) => text)).toEqual([""]);
    expect(doc.message).toBe("some pages could not be OCRed");
  });

  it("gives up on a lookup that takes over 3 s and still returns typed text", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(storedOcr).mockReturnValueOnce(new Promise(() => {}));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      seed([typed]);
      let settled = false;
      const read = readDocument(DOC).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(2999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const doc = await read;
      expect(doc.pages.map(({ text }) => text)).toEqual(["Typed line"]);
      expect(doc.message).toBe("some pages could not be OCRed");
      expect(warn.mock.calls).toEqual([["read_document: stored ocr lookup failed", "TimeoutError"]]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the timer after a fast lookup", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await indexed(0, ink, "quick");
      seed([ink]);
      expect(await pages()).toEqual([{ page: 1, text: "quick", source: "ocr" }]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not look up pages whose id is not a UUID", async () => {
    fakeCloud([
      {
        id: DOC,
        meta: { visibleName: "Journal", type: "DocumentType", parent: "" },
        files: {
          [`${DOC}.content`]: JSON.stringify({
            fileType: "notebook",
            cPages: { pages: [{ id: "not-a-uuid", idx: { value: "a" } }] },
          }),
          [`${DOC}/not-a-uuid.rm`]: ink,
        },
      },
    ]);
    expect(await pages()).toEqual([{ page: 1, text: "", source: undefined }]);
    expect(storedOcr).not.toHaveBeenCalled();
  });

  it("returns what /api/index stored, and nothing once the page bytes change", async () => {
    vi.mocked(ocrPage).mockResolvedValueOnce({ ocr: "hand words" });
    process.env.REMARKCP_AUTH_SECRET = "test-secret";
    seed([ink]);
    const res = await POST(
      new Request("http://localhost/api/index", {
        method: "POST",
        headers: { authorization: "Bearer test-secret", "content-type": "application/json" },
      }),
    );
    expect(res.status).toBe(200);
    expect(ocrPage).toHaveBeenCalledTimes(1);
    expect(await pages()).toEqual([{ page: 1, text: "hand words", source: "ocr" }]);

    seed([inkEdited]);
    expect(await pages()).toEqual([{ page: 1, text: "", source: undefined }]);
  });
});
