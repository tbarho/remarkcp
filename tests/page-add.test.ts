import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pageIdsFromContent, renderPage, resetRemarkableClient } from "@/lib/remarkable";
import { backupDocument, restoreDocument } from "@/lib/remarkable/backup";
import { addImagePage } from "@/lib/remarkable/page-add";
import { parseRm } from "@/lib/rm";
import { nonWhitePixels } from "@/lib/rm/png";
import { scanV6 } from "@/lib/rm/write";
import { ROOT_GET_URL, ROOT_PUT_URL, fakeCloud, sha256, type Seed } from "./fake-cloud";
import { blobCalls, blobFail, blobStore, resetBlob } from "./fake-blob";
import { AUTHOR, DOC, OTHER, PAGE1, PAGE2, bar, devicePage, notebook } from "./device-page";
import { ihdrOnly, makePng, rect } from "./make-png";

vi.mock("@vercel/blob", () => import("./fake-blob"));
vi.mock("@/lib/rm/png", async (orig) => {
  const m = await orig<typeof import("@/lib/rm/png")>();
  return { ...m, nonWhitePixels: vi.fn(m.nonWhitePixels) };
});
vi.mock("@/lib/rm", async (orig) => {
  const m = await orig<typeof import("@/lib/rm")>();
  return { ...m, parseRm: vi.fn(m.parseRm) };
});

const RM1 = `${DOC}/${PAGE1}.rm`;
const RM2 = `${DOC}/${PAGE2}.rm`;
let logs: Record<string, unknown>[] = [];

beforeEach(() => {
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  process.env.REMARKCP_STROKE_WRITE_IDS = DOC;
  process.env.BLOB_STORE_ID = "fixture-store";
  resetBlob();
  logs = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    logs.push(JSON.parse(String(line)));
  });
});

afterEach(() => {
  delete process.env.REMARKABLE_TOKEN;
  delete process.env.REMARKCP_STROKE_WRITE_IDS;
  delete process.env.BLOB_STORE_ID;
  resetRemarkableClient();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// The shape the tablet writes: pretty JSON, idx and template with timestamps, legacy fields.
const deviceContent = {
  cPages: {
    lastOpened: { timestamp: "1:2", value: PAGE2 },
    original: { timestamp: "0:0", value: -1 },
    pages: [
      { id: PAGE1, idx: { timestamp: "1:2", value: "ba" }, template: { timestamp: "1:1", value: "Blank" } },
      { id: PAGE2, idx: { timestamp: "1:2", value: "bb" }, template: { timestamp: "1:1", value: "P Lines medium" } },
    ],
    uuids: [{ first: AUTHOR, second: 1 }],
  },
  extraMetadata: { LastTool: "Finelinerv2" },
  fileType: "notebook",
  formatVersion: 2,
  pageCount: 2,
  pages: [PAGE1, PAGE2],
  orientation: "portrait",
};
const page1 = devicePage({ strokes: [bar(-300, -100, 400)] });
const page2 = devicePage();

function device(opts: { content?: Record<string, unknown>; pagedata?: string | null; schema?: "3" | "4" } = {}): Seed {
  const seed = notebook({ pages: { [PAGE1]: page1, [PAGE2]: page2 }, schema: opts.schema });
  seed.files![`${DOC}.content`] = JSON.stringify(opts.content ?? deviceContent, null, 4);
  if (opts.pagedata !== null) seed.files![`${DOC}.pagedata`] = opts.pagedata ?? "Blank\nP Lines medium\n";
  return seed;
}

const other: Seed = { id: OTHER, meta: { visibleName: "Other", type: "DocumentType" }, files: { [`${OTHER}.content`]: "{}" } };
const setup = (seed: Seed = device()) => fakeCloud([seed, other]);
type Cloud = ReturnType<typeof setup>;
const line = (c: Cloud, id: string) => {
  const { type, ...rest } = c.root().find((r) => r.id === id)!;
  void type;
  return rest;
};
const events = (outcome: string) => logs.filter((l) => l.outcome === outcome);
const names = (c: Cloud) => c.puts().map((r) => r.headers.get("rm-filename"));
// 12 rows of 3 runs: 36 strokes
const IMAGE = makePng(1404, 1872, (ctx) => {
  for (const x of [100, 300, 500]) rect(x, 600, 40, 12)(ctx);
});
const PNG = IMAGE.toString("base64");
const add = (extra: Partial<Parameters<typeof addImagePage>[0]> = {}) => addImagePage({ id: DOC, png: PNG, expectedPageCount: 2, ...extra });
const content = (c: Cloud) => JSON.parse(c.file(DOC, `${DOC}.content`).toString());

describe("add_image_page", () => {
  it("P1: appends a new last page; old files keep their hashes, only .content and .pagedata change", async () => {
    const c = setup();
    const before = new Map(c.docFiles(DOC).map((f) => [f.id, f.hash]));
    const otherBefore = line(c, OTHER);
    const res = await add({ expectedPageCount: 2 });
    expect(res).toMatchObject({
      page: 3,
      pageCountBefore: 2,
      pageCountAfter: 3,
      attempts: 1,
      strokes: 36,
      imageWidth: 1404,
      imageHeight: 1872,
      oldRootHash: expect.any(String),
      verified: true,
      restored: false,
      restoreVerified: null,
      reason: undefined,
    });
    expect(res.nonWhiteAfter).toBeGreaterThan(0);
    expect(res.newRootHash).toBe(c.state.hash);
    expect(res.generation).toBe(c.state.generation);
    const rmName = `${DOC}/${res.pageId}.rm`;
    const after = c.docFiles(DOC);
    expect(after).toHaveLength(before.size + 1);
    for (const [id, hash] of before) {
      const now = after.find((f) => f.id === id)!;
      if (id.endsWith(".content") || id.endsWith(".pagedata")) expect(now.hash).not.toBe(hash);
      else expect(now.hash).toBe(hash);
    }
    expect(c.file(DOC, RM1).equals(page1)).toBe(true);
    expect(c.file(DOC, RM2).equals(page2)).toBe(true);
    // the new page
    const rm = c.file(DOC, rmName);
    expect(sha256(rm)).toBe(res.newPageHash);
    expect(parseRm(rm).strokes).toHaveLength(36);
    expect(scanV6(rm).authors).toEqual(new Map([[1, AUTHOR]]));
    // .content: one entry appended after the last one, everything else as it was
    const json = content(c);
    expect(json.cPages.pages).toEqual([
      ...deviceContent.cPages.pages,
      { id: res.pageId, idx: { timestamp: "1:3", value: "bc" }, template: { timestamp: "1:4", value: "Blank" } },
    ]);
    expect(json).toEqual({
      ...deviceContent,
      cPages: { ...deviceContent.cPages, pages: json.cPages.pages },
      pageCount: 3,
      pages: [PAGE1, PAGE2, res.pageId],
    });
    expect(c.file(DOC, `${DOC}.content`).toString()).toBe(JSON.stringify(json, null, 4));
    expect(pageIdsFromContent(json, []).map((p) => p.id)).toEqual([PAGE1, PAGE2, res.pageId]);
    expect(c.file(DOC, `${DOC}.pagedata`).toString()).toBe("Blank\nP Lines medium\nBlank\n");
    // uploads: the changed files, the index and the root; never an existing page
    expect(names(c)).toEqual([`${DOC}.content`, rmName, `${DOC}.pagedata`, `${DOC}.docSchema`, "root.docSchema", "roothash"]);
    expect(line(c, OTHER)).toEqual(otherBefore);
    // the new page renders as page 3 through the read path
    const rendered = await renderPage(DOC, 3);
    expect(rendered.png.length).toBeGreaterThan(0);
  });

  it("P2: the backup holds only the docSchema, .content, .metadata and .pagedata", async () => {
    const c = setup();
    const files = c.docFiles(DOC);
    const docHash = line(c, DOC).hash;
    const { backupId } = await add();
    const manifest = JSON.parse(blobStore.get(`backups/${backupId}/manifest.json`)!.toString());
    expect(manifest.files.map((f: { id: string }) => f.id).sort()).toEqual([`${DOC}.content`, `${DOC}.metadata`, `${DOC}.pagedata`]);
    expect(manifest).toMatchObject({ docId: DOC, rootLine: { hash: docHash }, pages: [] });
    const keys = [...blobStore.keys()].filter((k) => k.includes("/blobs/")).map((k) => k.split("/").at(-1)).sort();
    const want = [docHash, ...files.filter((f) => !f.id.endsWith(".rm")).map((f) => f.hash)].sort();
    expect(keys).toEqual(want);
  });

  it("P3: restore_document after an append puts the old line back", async () => {
    const c = setup();
    const lineBefore = line(c, DOC);
    const { backupId, pageId } = await add();
    expect(line(c, DOC)).not.toEqual(lineBefore);
    const r = await restoreDocument(backupId);
    expect(r).toMatchObject({ restored: true, verified: true });
    expect(line(c, DOC)).toEqual(lineBefore);
    expect(pageIdsFromContent(content(c), []).map((p) => p.id)).toEqual([PAGE1, PAGE2]);
    expect(c.docFiles(DOC).some((f) => f.id.includes(pageId))).toBe(false);
    expect(c.file(DOC, RM1).equals(page1)).toBe(true);
  });

  it("P3b: a later restore refuses when a page blob the backup does not hold is gone or changed", async () => {
    const c = setup();
    const { backupId } = await add();
    const committed = line(c, DOC);
    const rm1 = c.docFiles(DOC).find((f) => f.id === RM1)!.hash;
    const rm2 = c.docFiles(DOC).find((f) => f.id === RM2)!.hash;
    const saved = c.blobs.get(rm1)!;
    const refused = async (message: string) => {
      const puts = c.puts().length;
      await expect(restoreDocument(backupId)).rejects.toMatchObject({ code: "unavailable", message });
      expect(c.puts()).toHaveLength(puts);
      expect(line(c, DOC)).toEqual(committed);
    };
    c.blobs.delete(rm1);
    await refused("backup incomplete");
    expect(events("restored")).toHaveLength(0);
    c.blobs.set(rm1, saved);
    c.blobs.set(rm2, Buffer.from("changed"));
    await refused("backup incomplete");
    c.blobs.set(rm2, page2);
    // any other read failure is not taken for a missing blob
    c.state.intercept = (req) => (req.url.endsWith(rm1) ? new Response("", { status: 500 }) : undefined);
    const err = await restoreDocument(backupId).catch((e) => e);
    expect(err).toMatchObject({ code: "unavailable", status: 500 });
    expect(line(c, DOC)).toEqual(committed);
    c.state.intercept = undefined;
    expect(await restoreDocument(backupId)).toMatchObject({ restored: true, verified: true });
  });

  it("P4: a v4 docSchema stays v4; compact content without templates or legacy fields gets a bare entry", async () => {
    const c = fakeCloud([notebook({ schema: "4" })]);
    const before = c.docFiles(DOC);
    const raw = c.file(DOC, `${DOC}.content`).toString();
    const res = await add();
    expect(res).toMatchObject({ verified: true, page: 3 });
    const entry = c.root().find((r) => r.id === DOC)!;
    expect(c.text(entry.hash).startsWith(`4\n0:${DOC}:${before.length + 1}:`)).toBe(true);
    const json = content(c);
    expect(json.cPages.pages.at(-1)).toEqual({ id: res.pageId, idx: { value: "c", timestamp: "1:1" } });
    expect(json).toEqual({ ...JSON.parse(raw), cPages: { ...JSON.parse(raw).cPages, pages: json.cPages.pages } });
    expect("pageCount" in json || "pages" in json).toBe(false);
    expect(c.file(DOC, `${DOC}.content`).toString()).toBe(JSON.stringify(json));
  });

  it("P5: author index defaults to 1; .pagedata without a final newline or empty gets one Blank line", async () => {
    const noSecond = { ...deviceContent, cPages: { ...deviceContent.cPages, uuids: [{ first: AUTHOR.toUpperCase() }] } };
    const c = setup(device({ content: noSecond, pagedata: "Blank\nBlank" }));
    const res = await add();
    expect(scanV6(c.file(DOC, `${DOC}/${res.pageId}.rm`)).authors).toEqual(new Map([[1, AUTHOR]]));
    expect(c.file(DOC, `${DOC}.pagedata`).toString()).toBe("Blank\nBlank\nBlank\n");
    const d = setup(device({ pagedata: "" }));
    await add();
    expect(d.file(DOC, `${DOC}.pagedata`).toString()).toBe("Blank\n");
  });

  it("P6: a deleted last page still sorts before the new one", async () => {
    const withDeleted = {
      ...deviceContent,
      cPages: {
        ...deviceContent.cPages,
        pages: [...deviceContent.cPages.pages, { id: "gone", idx: { timestamp: "1:2", value: "bz" }, deleted: { timestamp: "1:3", value: 1 } }],
      },
    };
    const c = setup(device({ content: withDeleted }));
    const res = await add({ expectedPageCount: 2 });
    expect(res).toMatchObject({ page: 3, pageCountBefore: 2, verified: true });
    const json = content(c);
    expect(json.cPages.pages.at(-1)).toEqual({ id: res.pageId, idx: { timestamp: "1:4", value: "bzn" } });
    expect(pageIdsFromContent(json, []).map((p) => p.id)).toEqual([PAGE1, PAGE2, res.pageId]);
  });

  it("P7: old entries go back byte for byte; new stamps follow the author's highest counter", async () => {
    // key orders zod would move, stamps of two authors, odd timestamp values
    const pages = [
      { deleted: { timestamp: "2:9", value: 0 }, id: PAGE1, idx: { timestamp: "1:50", value: "ba" }, template: { value: "Blank", timestamp: "2:7" } },
      { scrollTime: { timestamp: "2:12", value: 3 }, template: { timestamp: "x", value: "Blank" }, idx: { value: "bb", timestamp: 5 }, id: PAGE2 },
    ];
    const odd = {
      ...deviceContent,
      cPages: { uuids: [{ second: 2, first: AUTHOR }], lastOpened: { timestamp: "2:3", value: PAGE2 }, pages, tags: [{ timestamp: "2:11" }] },
    };
    const c = setup(device({ content: odd }));
    const res = await add();
    expect(res).toMatchObject({ page: 3, verified: true });
    expect(scanV6(c.file(DOC, `${DOC}/${res.pageId}.rm`)).authors).toEqual(new Map([[2, AUTHOR]]));
    const json = content(c);
    expect(json.cPages.pages.slice(0, 2).map((p: unknown) => JSON.stringify(p))).toEqual(pages.map((p) => JSON.stringify(p)));
    expect(JSON.stringify(json.cPages.uuids)).toBe(JSON.stringify(odd.cPages.uuids));
    expect(JSON.stringify(json.cPages.pages[2])).toBe(
      JSON.stringify({ id: res.pageId, idx: { value: "bc", timestamp: "2:13" }, template: { timestamp: "2:14", value: "Blank" } }),
    );
  });

  describe("refusals write nothing and save no backup", () => {
    const nothing = (c: Cloud) => {
      expect(c.puts()).toHaveLength(0);
      expect(blobCalls.filter((b) => b.op === "put")).toHaveLength(0);
    };

    it("R1: a notebook not on the allowlist, before any cloud read", async () => {
      const c = setup();
      await expect(addImagePage({ id: OTHER, png: PNG, expectedPageCount: 0 })).rejects.toMatchObject({ code: "invalid_input", message: "document not enabled for stroke writes" });
      expect(c.requests).toHaveLength(0);
      nothing(c);
    });

    it("R2: image refusals come before any cloud read", async () => {
      const c = setup();
      const cases: [string, string][] = [
        [Buffer.from("this is not a png at all").toString("base64"), "not a PNG"],
        ["A".repeat(4 * 1024 * 1024 + 4), "png is larger than 3 MB"],
        ["not*base64", "png is not base64"],
        [ihdrOnly(4097, 100).toString("base64"), "image is larger than 4096 px on a side"],
        [ihdrOnly(100, 100).toString("base64"), "unreadable PNG"],
      ];
      for (const [png, message] of cases) {
        await expect(add({ png })).rejects.toMatchObject({ code: "invalid_input", message });
      }
      const dense = makePng(1404, 1872, (ctx) => {
        for (let x = 0; x < 1404; x += 2) rect(x, 0, 1, 1872)(ctx);
      });
      await expect(add({ png: dense.toString("base64") })).rejects.toMatchObject({ message: "image too dense" });
      expect(c.requests).toHaveLength(0);
      nothing(c);
    });

    it("R3: a page count other than expectedPageCount", async () => {
      const c = setup();
      await expect(add({ expectedPageCount: 3 })).rejects.toMatchObject({ code: "invalid_input", message: "page count changed" });
      nothing(c);
      expect(events("page_count_changed")).toEqual([expect.objectContaining({ docId: DOC, pageCount: 2 })]);
    });

    it("R4: content without cPages pages, string indexes or a tablet author", async () => {
      const bad = [
        { fileType: "notebook", pages: [PAGE1, PAGE2] },
        { ...deviceContent, cPages: { ...deviceContent.cPages, pages: [] } },
        { ...deviceContent, cPages: { ...deviceContent.cPages, pages: [{ id: PAGE1, idx: { value: 1 } }] } },
        { ...deviceContent, cPages: { ...deviceContent.cPages, uuids: [] } },
        { ...deviceContent, cPages: { ...deviceContent.cPages, uuids: [{ first: "not-a-uuid", second: 1 }] } },
        { ...deviceContent, cPages: { ...deviceContent.cPages, uuids: [{ first: AUTHOR, second: 0 }] } },
      ];
      for (const body of bad) {
        const c = setup(device({ content: body }));
        const expectedPageCount = pageIdsFromContent(body, c.docFiles(DOC)).length;
        await expect(add({ expectedPageCount })).rejects.toMatchObject({ code: "invalid_input", message: "unsupported notebook content" });
        nothing(c);
      }
    });

    it("R5: a PDF is not a notebook", async () => {
      const c = setup(notebook({ content: { fileType: "pdf", cPages: { pages: [], uuids: [] } } }));
      await expect(add()).rejects.toMatchObject({ message: "only notebooks can be written" });
      nothing(c);
    });

    it("R6: a page that fails its own parse is never written", async () => {
      const c = setup();
      vi.mocked(parseRm).mockReturnValueOnce({ text: "", highlights: [], strokes: [], rootText: null });
      await expect(add()).rejects.toMatchObject({ code: "unavailable", message: "encode self-check failed" });
      nothing(c);
    });
  });

  it("C1: a 412 starts over with a fresh read and backup", async () => {
    const c = setup();
    c.state.conflicts = 1;
    const res = await add();
    expect(res).toMatchObject({ attempts: 2, verified: true, page: 3 });
    expect(events("conflict_412")).toHaveLength(1);
    expect(events("backed_up")).toHaveLength(2);
    expect(pageIdsFromContent(content(c), []).map((p) => p.id)).toEqual([PAGE1, PAGE2, res.pageId]);
  });

  it("C2: three 412s give up with nothing committed", async () => {
    const c = setup();
    const root = c.state.hash;
    c.state.conflicts = 3;
    await expect(add()).rejects.toMatchObject({ code: "unavailable", status: 412, message: "generation conflict; nothing committed after 3 attempts" });
    expect(c.state.hash).toBe(root);
    expect(events("gave_up")).toHaveLength(1);
  });

  it("C3: a root that moves before the swap starts over", async () => {
    const c = setup();
    c.state.intercept = (req, n) => {
      if (req.method === "GET" && req.url === ROOT_GET_URL && n === 2) c.tabletWrite(OTHER, `${OTHER}.content`, '{"x":1}');
      return undefined;
    };
    expect(await add()).toMatchObject({ attempts: 2, verified: true });
    expect(events("root_changed")).toHaveLength(1);
  });

  it("C4: a lost root PUT acknowledgement that landed is verified as committed", async () => {
    const c = setup();
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await real(input, init);
      if (String(input) === ROOT_PUT_URL) throw new TypeError("network down");
      return res;
    });
    const res = await add();
    expect(res).toMatchObject({ verified: true, attempts: 1, generation: c.state.generation });
    expect(events("error")).toHaveLength(0);
  });

  it("C5: a lost acknowledgement that did not land fails with the backupId", async () => {
    const c = setup();
    const root = c.state.hash;
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === ROOT_PUT_URL) throw new TypeError("network down");
      return real(input, init);
    });
    const err = await add().catch((e) => e);
    expect(err).toMatchObject({ code: "unavailable" });
    expect(err.message).toContain(`; backupId ${events("backed_up")[0].backupId}`);
    expect(c.state.hash).toBe(root);
  });

  it("C6: past the deadline nothing is committed", async () => {
    const c = setup();
    const t0 = Date.now();
    let clock = t0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    vi.spyOn(console, "log").mockImplementation((l: unknown) => {
      const row = JSON.parse(String(l));
      logs.push(row);
      if (row.outcome === "backed_up") clock = t0 + 151_000;
    });
    await expect(add()).rejects.toMatchObject({ message: expect.stringContaining("deadline; nothing committed; backupId ") });
    expect(c.puts()).toHaveLength(0);
  });

  // The new page read back after the commit is replaced by other bytes.
  const tamper = (c: Cloud, body: () => Response, then?: () => void) => {
    let hash = "";
    c.state.intercept = (req) => {
      if (req.method === "PUT" && req.headers.get("rm-filename")?.endsWith(".rm")) hash = sha256(req.body);
      if (req.method === "GET" && hash && req.url.endsWith(`/${hash}`)) {
        then?.();
        return body();
      }
      return undefined;
    };
  };

  it("V1: a verify failure restores the old line", async () => {
    const c = setup();
    const lineBefore = line(c, DOC);
    tamper(c, () => new Response("tampered"));
    const res = await add();
    expect(res).toMatchObject({ verified: false, reason: "mismatch", restored: true, restoreVerified: true, nonWhiteAfter: null });
    expect(line(c, DOC)).toEqual(lineBefore);
    expect(events("verify_failed")).toHaveLength(1);
    expect(events("restored")).toHaveLength(1);
  });

  it("V2: a read-back that fails twice is an error and is restored; one that fails once is retried", async () => {
    const c = setup();
    const lineBefore = line(c, DOC);
    tamper(c, () => new Response("", { status: 500 }));
    expect(await add()).toMatchObject({ verified: false, reason: "error", restored: true });
    expect(line(c, DOC)).toEqual(lineBefore);
    const d = setup();
    let failed = 0;
    // the second read goes to the cloud
    tamper(d, () => (failed++ < 1 ? new Response("", { status: 500 }) : (undefined as unknown as Response)));
    vi.mocked(nonWhitePixels).mockRejectedValueOnce(new Error("boom"));
    expect(await add()).toMatchObject({ verified: true, nonWhiteAfter: null });
    expect(failed).toBe(2);
  });

  it("V3: a document changed by the tablet after the commit is not restored", async () => {
    const c = setup();
    c.state.intercept = (req, n) => {
      if (req.method === "GET" && req.url === ROOT_GET_URL && n === 3) c.tabletWrite(DOC, `${DOC}.pagedata`, "Blank\n");
      return undefined;
    };
    const res = await add();
    expect(res).toMatchObject({ verified: false, reason: "doc_changed", restored: false, restoreVerified: null });
    expect(c.file(DOC, `${DOC}.pagedata`).toString()).toBe("Blank\n");
  });

  it("V4: a failed restore is logged and reported", async () => {
    const c = setup();
    tamper(c, () => new Response("tampered"), () => {
      blobFail.get = 10;
    });
    const res = await add();
    expect(res).toMatchObject({ verified: false, restored: false, restoreVerified: null });
    expect(events("restore_failed")).toHaveLength(1);
  });

  it("L1: logs carry ids, hashes and counts, never image bytes", async () => {
    setup();
    const res = await add();
    const all = JSON.stringify(logs);
    expect(all).not.toContain(PNG.slice(0, 40));
    expect(events("committed")).toEqual([
      expect.objectContaining({ tool: "add_image_page", docId: DOC, pageId: res.pageId, strokes: 36, newPageHash: res.newPageHash, generation: res.generation }),
    ]);
    for (const l of logs) {
      for (const v of Object.values(l)) expect(typeof v === "string" ? v.length : 0).toBeLessThan(100);
    }
  });

  it("B1: backup_document still saves every file", async () => {
    const c = setup();
    const res = await backupDocument(DOC);
    const manifest = JSON.parse(blobStore.get(`backups/${res.backupId}/manifest.json`)!.toString());
    expect(manifest.files).toHaveLength(c.docFiles(DOC).length);
    expect(res.pages.map((p) => p.pageId)).toEqual([PAGE1, PAGE2]);
  });
});
