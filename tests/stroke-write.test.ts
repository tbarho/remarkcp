import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemarkableError, renderPage, resetRemarkableClient } from "@/lib/remarkable";
import { assertAllowed, backupDocument, restoreDocument, strokeWriteIds } from "@/lib/remarkable/backup";
import { MAX_PAGE_STROKES, writePage, writePageStrokes } from "@/lib/remarkable/stroke-write";
import { RmError, parseRm, strokesToSvg } from "@/lib/rm";
import { block, encodeLinesAppend, lineBlock, taggedId, taggedU32 } from "@/lib/rm/write";
import { nonWhitePixels } from "@/lib/rm/png";
import { ROOT_GET_URL, ROOT_PUT_URL, fakeCloud, sha256, type Seed } from "./fake-cloud";
import { blobCalls, blobFail, blobHook, blobStore, resetBlob } from "./fake-blob";
import { DOC, OTHER, PAGE1, PAGE2, PAGE3, AUTHOR, bar, dot, devicePage, notebook } from "./device-page";
import { pngPixels } from "./png-pixels";
import { writeLegacyRm } from "./rm-write";

vi.mock("@vercel/blob", () => import("./fake-blob"));
vi.mock("@/lib/rm/png", async (orig) => {
  const m = await orig<typeof import("@/lib/rm/png")>();
  return { ...m, nonWhitePixels: vi.fn(m.nonWhitePixels) };
});
vi.mock("@/lib/rm", async (orig) => {
  const m = await orig<typeof import("@/lib/rm")>();
  return { ...m, parseRm: vi.fn(m.parseRm), strokesToSvg: vi.fn(m.strokesToSvg) };
});

const RM1 = `${DOC}/${PAGE1}.rm`;
const SECRET = "secret-b";
let logs: Record<string, unknown>[] = [];

beforeEach(() => {
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  process.env.REMARKCP_STROKE_WRITE_IDS = `${DOC}, ${SECRET}`;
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

const other: Seed = { id: OTHER, meta: { visibleName: "Other", type: "DocumentType" }, files: { [`${OTHER}.content`]: "{}" } };
const setup = (opts: Parameters<typeof notebook>[0] = {}, extra: Seed[] = [other]) => fakeCloud([notebook(opts), ...extra]);
type Cloud = ReturnType<typeof setup>;
const names = (c: Cloud) => c.puts().map((r) => r.headers.get("rm-filename"));
const rootPuts = (c: Cloud) => c.puts().filter((r) => r.url === ROOT_PUT_URL);
const manifests = () => [...blobStore.keys()].filter((k) => k.endsWith("/manifest.json"));
// the root line type field is rewritten to 0 by every root write (existing behaviour), so it is not compared
const line = (c: Cloud, id: string) => {
  const { type, ...rest } = c.root().find((r) => r.id === id)!;
  void type;
  return rest;
};
const events = (outcome: string) => logs.filter((l) => l.outcome === outcome);
const write = (extra: Partial<Parameters<typeof writePageStrokes>[0]> = {}) =>
  writePageStrokes({ id: DOC, page: 1, text: "HELLO 1", ...extra });
const tabletPage = devicePage({ strokes: [bar(-300, -100, 400), bar(100, 200, 500)] });

describe("backup_document", () => {
  it("B1: saves a v3 notebook, manifest last, without touching the cloud", async () => {
    const c = setup({ pages: { [PAGE1]: devicePage({ strokes: [bar(-300, -100, 400)] }), [PAGE2]: undefined, [PAGE3]: Buffer.from("garbage") } });
    const res = await backupDocument(DOC);
    expect(c.puts()).toHaveLength(0);
    const puts = blobCalls.filter((b) => b.op === "put");
    expect(puts.at(-1)!.key).toBe(`backups/${res.backupId}/manifest.json`);
    for (const p of puts) expect(p.opts).toMatchObject({ access: "private", addRandomSuffix: false });
    const files = c.docFiles(DOC);
    for (const f of files) expect(blobStore.has(`backups/${res.backupId}/blobs/${f.hash}`)).toBe(true);
    expect(blobStore.has(`backups/${res.backupId}/blobs/${res.docSchemaHash}`)).toBe(true);
    const manifest = JSON.parse(blobStore.get(`backups/${res.backupId}/manifest.json`)!.toString());
    expect(manifest).toMatchObject({ version: 1, docId: DOC, rootHash: c.state.hash, generation: 7, schema: "3" });
    expect(manifest.files).toHaveLength(files.length);
    expect(res.pages).toEqual([
      { page: 1, pageId: PAGE1, rmHash: sha256(Buffer.from(devicePage({ strokes: [bar(-300, -100, 400)] }))), strokes: 1 },
      { page: 2, pageId: PAGE2, rmHash: null, strokes: null },
      { page: 3, pageId: PAGE3, rmHash: sha256("garbage"), strokes: null },
    ]);
    expect(events("saved")).toHaveLength(1);
    expect(res.generation).toBe(7);
  });

  it("B2: a v4 docSchema keeps its raw bytes", async () => {
    const c = setup({ schema: "4" });
    const res = await backupDocument(DOC);
    const saved = blobStore.get(`backups/${res.backupId}/blobs/${res.docSchemaHash}`)!;
    expect(saved.toString().startsWith("4\n0:")).toBe(true);
    expect(sha256(saved)).toBe(res.docSchemaHash);
    expect(c.blobs.get(res.docSchemaHash)!.equals(saved)).toBe(true);
  });

  it("B3: refuses documents that are not allowed, missing, deleted, not notebooks", async () => {
    const c = setup();
    await expect(backupDocument(OTHER)).rejects.toMatchObject({ code: "invalid_input", message: "document not enabled for stroke writes" });
    await expect(backupDocument(OTHER)).rejects.not.toThrow(SECRET);
    expect(c.requests).toHaveLength(0);
    await expect(backupDocument(SECRET)).rejects.toMatchObject({ code: "not_found" });
  });

  it("B3: refuses deleted docs, pdfs, folders and broken metadata", async () => {
    for (const seed of [
      notebook({ meta: { type: "DocumentType", deleted: true } }),
      notebook({ meta: { type: "CollectionType" } }),
      notebook({ content: { fileType: "pdf" } }),
    ]) {
      setup({ ...{} }, [seed.id === DOC ? other : other]);
      fakeCloud([seed]);
      await expect(backupDocument(DOC)).rejects.toMatchObject({ code: "invalid_input", message: "only notebooks can be written" });
    }
    const c = setup();
    c.tabletWrite(DOC, `${DOC}.metadata`, null);
    await expect(backupDocument(DOC)).rejects.toMatchObject({ message: "only notebooks can be written" });
    const d = setup();
    d.tabletWrite(DOC, `${DOC}.content`, null);
    await expect(backupDocument(DOC)).rejects.toMatchObject({ message: "only notebooks can be written" });
    const e = setup();
    e.tabletWrite(DOC, `${DOC}.content`, "{not json");
    await expect(backupDocument(DOC)).rejects.toMatchObject({ code: "unavailable", message: "unreadable document metadata" });
  });

  it("B3: storage and size failures", async () => {
    setup();
    delete process.env.BLOB_STORE_ID;
    await expect(backupDocument(DOC)).rejects.toMatchObject({ code: "unconfigured", message: "backup storage not configured" });
    expect(blobCalls).toHaveLength(0);
    process.env.BLOB_STORE_ID = "fixture-store";
    blobFail.put = 1;
    await expect(backupDocument(DOC)).rejects.toThrow("blob put failed");
    blobHook.get = (key) => (key.endsWith("manifest.json") ? Buffer.from("other") : undefined);
    await expect(backupDocument(DOC)).rejects.toMatchObject({ message: "backup could not be verified" });
    blobHook.get = () => null;
    await expect(backupDocument(DOC)).rejects.toMatchObject({ message: "backup could not be verified" });
    blobHook.get = () => "304";
    await expect(backupDocument(DOC)).rejects.toMatchObject({ message: "backup could not be verified" });
    fakeCloud([notebook({ pages: { [PAGE1]: Buffer.alloc(50 * 1024 * 1024 + 1) } })]);
    await expect(backupDocument(DOC)).rejects.toMatchObject({ code: "invalid_input", message: "document is larger than 50 MB" });
  });

  it("B3: tampered cloud blobs and docSchemas are refused", async () => {
    const c = setup();
    const rmHash = c.docFiles(DOC).find((f) => f.id === RM1)!.hash;
    c.state.intercept = (req) => (req.url.endsWith(`/${rmHash}`) ? new Response("tampered") : undefined);
    await expect(backupDocument(DOC)).rejects.toMatchObject({ code: "unavailable", message: "blob hash mismatch" });
    const d = setup();
    const docHash = d.root().find((r) => r.id === DOC)!.hash;
    const otherText = d.text(d.root().find((r) => r.id === OTHER)!.hash);
    d.state.intercept = (req) => (req.url.endsWith(`/${docHash}`) ? new Response(otherText) : undefined);
    await expect(backupDocument(DOC)).rejects.toMatchObject({ message: "blob hash mismatch" });
  });

  it("B4: a partial backup (made before add_image_page became a PDF upload) restores only while the blobs it lacks are still in the cloud", async () => {
    const c = setup();
    const { backupId } = await backupDocument(DOC);
    const key = `backups/${backupId}/manifest.json`;
    const manifest = JSON.parse(blobStore.get(key)!.toString());
    const rm1 = c.docFiles(DOC).find((f) => f.id === RM1)!.hash;
    manifest.files = manifest.files.filter((f: { hash: string }) => f.hash !== rm1);
    blobStore.set(key, Buffer.from(JSON.stringify(manifest)));
    const saved = c.blobs.get(rm1)!;
    const puts = c.puts().length;
    c.blobs.delete(rm1);
    await expect(restoreDocument(backupId)).rejects.toMatchObject({ code: "unavailable", message: "backup incomplete" });
    c.blobs.set(rm1, Buffer.from("changed"));
    await expect(restoreDocument(backupId)).rejects.toMatchObject({ code: "unavailable", message: "backup incomplete" });
    c.blobs.set(rm1, saved);
    // any other read failure is not taken for a missing blob
    c.state.intercept = (req) => (req.url.endsWith(rm1) ? new Response("", { status: 500 }) : undefined);
    await expect(restoreDocument(backupId)).rejects.toMatchObject({ code: "unavailable", status: 500 });
    expect(c.puts()).toHaveLength(puts);
    c.state.intercept = undefined;
    expect(await restoreDocument(backupId)).toMatchObject({ docId: DOC });
  });

  it("strokeWriteIds trims and drops blanks", () => {
    process.env.REMARKCP_STROKE_WRITE_IDS = " a , ,b,";
    expect(strokeWriteIds()).toEqual(["a", "b"]);
    delete process.env.REMARKCP_STROKE_WRITE_IDS;
    expect(strokeWriteIds()).toEqual([]);
    expect(() => assertAllowed("a")).toThrow(RemarkableError);
  });
});

describe("write_page_strokes", () => {
  it("W1: appends a layer, keeps everything else, verifies and logs", async () => {
    const c = setup();
    const orig = Buffer.from(c.file(DOC, RM1));
    const before = c.docFiles(DOC);
    const otherLine = line(c, OTHER);
    const png0 = pngPixels((await renderPage(DOC, 1)).png);
    c.requests.length = 0;
    const res = await write({ expectedPageHash: sha256(orig) });
    expect(names(c)).toEqual([RM1, `${DOC}.docSchema`, "root.docSchema", "roothash"]);
    const after = c.docFiles(DOC);
    for (const f of before) {
      if (f.id !== RM1) expect(after.find((a) => a.id === f.id)!.hash).toBe(f.hash);
    }
    expect(line(c, OTHER)).toEqual(otherLine);
    const next = c.file(DOC, RM1);
    expect(next.subarray(0, orig.length).equals(orig)).toBe(true);
    expect(JSON.parse(c.file(DOC, `${DOC}.content`).toString()).unknownKey).toBe(1);
    expect(res).toMatchObject({
      pageId: PAGE1,
      attempts: 1,
      originalStrokes: 1,
      totalStrokes: 1 + res.newStrokes,
      prefixIdentical: true,
      verified: true,
      restored: false,
      oldPageHash: sha256(orig),
      newPageHash: sha256(next),
      oldRootHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      newRootHash: c.state.hash,
      generation: c.state.generation,
    });
    expect(res.newStrokes).toBe(10);
    expect(res.nonWhiteAfter!).toBeGreaterThan(res.nonWhiteBefore);
    expect(parseRm(next).strokes).toHaveLength(res.totalStrokes);
    expect(blobStore.has(`backups/${res.backupId}/manifest.json`)).toBe(true);
    const s = 900 / 1404;
    const { bbox } = res;
    const dark = (p: ReturnType<typeof pngPixels>) =>
      p.dark(Math.floor((bbox.x + 702) * s), Math.floor(bbox.y * s), Math.ceil((bbox.x + bbox.width + 702) * s), Math.ceil((bbox.y + bbox.height) * s));
    const png1 = pngPixels((await renderPage(DOC, 1)).png);
    expect(dark(png0)).toBe(0);
    expect(dark(png1)).toBeGreaterThan(50);
    expect(events("committed")).toHaveLength(1);
    expect(events("verified")).toHaveLength(1);
    const all = JSON.stringify(logs);
    expect(all).not.toContain("HELLO");
    expect(all).not.toContain(SECRET);
    expect(logs[0]).toMatchObject({ event: "remarkcp_stroke_write", tool: "write_page_strokes", docId: DOC, attempt: 1 });
  });

  it("W2: a v4 doc keeps schema 4", async () => {
    const c = setup({ schema: "4" });
    await write();
    const entry = c.root().find((r) => r.id === DOC)!;
    expect(c.text(entry.hash).startsWith("4\n0:")).toBe(true);
    expect(c.text(c.state.hash)).toContain(DOC);
  });

  it("W3: a root change on another doc retries and keeps that change", async () => {
    const c = setup();
    c.state.intercept = (req, n) => {
      if (req.method === "GET" && req.url === ROOT_GET_URL && n === 2) c.tabletWrite(OTHER, `${OTHER}.content`, '{"x":1}');
      return undefined;
    };
    const res = await write();
    expect(res.attempts).toBe(2);
    expect(manifests()).toHaveLength(2);
    expect(manifests().some((k) => k.includes(res.backupId))).toBe(true);
    expect(c.file(OTHER, `${OTHER}.content`).toString()).toBe('{"x":1}');
    expect(events("root_changed")).toHaveLength(1);
  });

  it("W4: a page change retries on the tablet's new bytes", async () => {
    const c = setup();
    c.state.intercept = (req, n) => {
      if (req.method === "GET" && req.url === ROOT_GET_URL && n === 2) c.tabletWrite(DOC, RM1, tabletPage);
      return undefined;
    };
    const res = await write();
    const final = c.file(DOC, RM1);
    expect(final.subarray(0, tabletPage.length).equals(tabletPage)).toBe(true);
    expect(parseRm(final).strokes).toHaveLength(2 + res.newStrokes);
    expect(res.attempts).toBe(2);
    expect(res.originalStrokes).toBe(2);
  });

  it("W5: with a correct expectedPageHash a changed page aborts without our write", async () => {
    const c = setup();
    const orig = sha256(Buffer.from(c.file(DOC, RM1)));
    c.state.intercept = (req, n) => {
      if (req.method === "GET" && req.url === ROOT_GET_URL && n === 2) c.tabletWrite(DOC, RM1, tabletPage);
      return undefined;
    };
    const root = () => c.state.hash;
    await expect(write({ expectedPageHash: orig })).rejects.toMatchObject({ code: "invalid_input", message: "page changed" });
    expect(rootPuts(c)).toHaveLength(0);
    expect(c.file(DOC, RM1).equals(tabletPage)).toBe(true);
    expect(root()).toBe(c.state.hash);
    expect(events("page_changed")).toHaveLength(1);
  });

  it("W6: a wrong expectedPageHash on the first read writes nothing", async () => {
    const c = setup();
    await expect(write({ expectedPageHash: "0".repeat(64) })).rejects.toMatchObject({ message: "page changed" });
    expect(c.puts()).toHaveLength(0);
    expect(blobCalls.filter((b) => b.op === "put")).toHaveLength(0);
  });

  it("W7: three 412s give up with nothing committed", async () => {
    const c = setup();
    const before = c.rootText();
    c.state.conflicts = 3;
    await expect(write()).rejects.toMatchObject({ code: "unavailable", status: 412, message: expect.stringContaining("nothing committed after 3 attempts") });
    expect(c.rootText()).toBe(before);
    expect(manifests()).toHaveLength(3);
    expect(events("conflict_412")).toHaveLength(3);
    expect(events("gave_up")).toHaveLength(1);
  });

  it("W8: one 412 then success", async () => {
    const c = setup();
    c.state.conflicts = 1;
    expect((await write()).attempts).toBe(2);
  });

  it("W9 and W10: a failing or mismatched root PUT stops without retry", async () => {
    const c = setup();
    c.state.intercept = (req) => (req.url === ROOT_PUT_URL ? new Response("", { status: 500 }) : undefined);
    await expect(write()).rejects.toMatchObject({ code: "unavailable", status: 500 });
    expect(rootPuts(c)).toHaveLength(1);
    // W11b: the head is not ours, so the error is logged with the backupId and rethrown
    expect(events("error")).toEqual([expect.objectContaining({ backupId: events("backed_up")[0].backupId })]);
    expect(events("verified")).toHaveLength(0);
    const d = setup();
    d.state.intercept = (req) => (req.url === ROOT_PUT_URL ? Response.json({ hash: "0".repeat(64), generation: 9 }) : undefined);
    await expect(write()).rejects.toMatchObject({ message: expect.stringContaining("root hash mismatch") });
    expect(rootPuts(d)).toHaveLength(1);
  });

  // The page read back after the commit is replaced by other bytes.
  const tamperReadBack = (c: Cloud, then?: () => void) => {
    let hash = "";
    c.state.intercept = (req) => {
      if (req.method === "PUT" && req.headers.get("rm-filename") === RM1) hash = sha256(req.body);
      if (req.method === "GET" && hash && req.url.endsWith(`/${hash}`)) {
        then?.();
        return new Response("tampered");
      }
      return undefined;
    };
  };

  it("W11a: a lost root PUT acknowledgement that landed is verified as committed, even after a tablet write", async () => {
    const c = setup();
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await real(input, init);
      if (String(input) === ROOT_PUT_URL) {
        // the tablet syncs another document before our check
        c.tabletWrite(OTHER, `${OTHER}.content`, '{"w":1}');
        throw new TypeError("network down");
      }
      return res;
    });
    const res = await write();
    expect(res).toMatchObject({ verified: true, restored: false, restoreVerified: null, attempts: 1, generation: c.state.generation });
    expect(res.newRootHash).not.toBe(c.state.hash);
    expect(events("committed")).toHaveLength(1);
    expect(events("verified")).toHaveLength(1);
    expect(events("error")).toHaveLength(0);
  });

  it("W11c: a lost acknowledgement that did not land fails after the backed_up log, with the backupId", async () => {
    const c = setup();
    const rootBefore = c.state.hash;
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === ROOT_PUT_URL) throw new TypeError("network down");
      return real(input, init);
    });
    const err = await write().catch((e) => e);
    expect(err).toMatchObject({ code: "unavailable" });
    expect(err.message).toContain(`; backupId ${events("backed_up")[0].backupId}`);
    expect(events("backed_up")).toHaveLength(1);
    expect(events("error")).toHaveLength(1);
    expect(c.state.hash).toBe(rootBefore);
  });

  it("W11d: when the lost-ack check itself fails the original error is rethrown and logged", async () => {
    setup();
    const real = globalThis.fetch;
    let down = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === ROOT_PUT_URL) {
        down = true;
        return new Response("", { status: 500 });
      }
      if (down && String(input) === ROOT_GET_URL) throw new TypeError("still down");
      return real(input, init);
    });
    await expect(write()).rejects.toMatchObject({ code: "unavailable", status: 500, message: expect.stringContaining("; backupId ") });
    expect(events("error")).toEqual([expect.objectContaining({ backupId: events("backed_up")[0].backupId })]);
    expect(events("verified")).toHaveLength(0);
  });

  it("W20: every post-backup error carries the backupId, foreign errors included", async () => {
    setup();
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      const l = JSON.parse(String(line));
      logs.push(l);
      if (l.outcome === "committed") throw new Error("secret detail");
    });
    const err = await write().catch((e) => e);
    expect(err).toBeInstanceOf(RemarkableError);
    expect(err).toMatchObject({ code: "unavailable", message: `unexpected error; backupId ${events("backed_up")[0].backupId}` });
    expect(err.message).not.toContain("secret");
  });

  it("W22: a restore refused because the document moved is neither restored nor restoreVerified", async () => {
    const c = setup();
    tamperReadBack(c, () => c.tabletWrite(DOC, RM1, tabletPage));
    expect(await write()).toMatchObject({ verified: false, restored: false, restoreVerified: false });
  });

  it("W21: a restore whose read-back does not show it is restored but not restoreVerified", async () => {
    const c = setup();
    let hash = "";
    let puts = 0;
    let committed: { hash: string; generation: number } | undefined;
    c.state.intercept = (req) => {
      if (req.method === "PUT" && req.headers.get("rm-filename") === RM1) hash = sha256(req.body);
      if (req.method === "PUT" && req.url === ROOT_PUT_URL) puts++;
      if (req.method === "GET" && req.url === ROOT_GET_URL && puts === 1) committed ??= { hash: c.state.hash, generation: c.state.generation };
      if (req.method === "GET" && req.url === ROOT_GET_URL && puts === 2) return Response.json(committed);
      if (req.method === "GET" && hash && req.url.endsWith(`/${hash}`)) return new Response("tampered");
      return undefined;
    };
    expect(await write()).toMatchObject({ verified: false, restored: true, restoreVerified: false });
  });

  it("W16b: author falls back to the page's line author (PR 210), not the content uuid", async () => {
    const strokes = [bar(0, 8, 0), bar(0, 8, 40)];
    const content = { fileType: "notebook", cPages: { pages: [{ id: PAGE1, idx: { value: "a" } }], uuids: [{ first: AUTHOR, second: 1 }] } };
    // author block registers 2 but not the content uuid
    const c = setup({ content, pages: { [PAGE1]: devicePage({ uuid: OTHER, author: 2, lineAuthor: 2, strokes }) } });
    const orig = Buffer.from(c.file(DOC, RM1));
    const res = await write();
    expect(res).toMatchObject({ authorSource: "lines", verified: true });
    const mine = parseRm(c.file(DOC, RM1)).strokes.slice(2);
    const rebuilt = encodeLinesAppend([0, 11], 2, 22, mine.map((st) => st.points.map((p) => ({ x: p.x, y: p.y }))));
    expect(c.file(DOC, RM1).subarray(orig.length).toString("hex")).toBe(rebuilt.toString("hex"));
  });

  it("W16d: the line author is the max by (part1, part2), not the last, first or highest part2", async () => {
    const content = { fileType: "notebook", cPages: { pages: [{ id: PAGE1, idx: { value: "a" } }], uuids: [{ first: AUTHOR, second: 1 }] } };
    const pt = bar(0, 8, 0);
    // ids [1,21] [2,20] [2,5] [1,22]: the max is [2,20]; the last line, the first line and the highest part2 all say author 1
    const extra = [lineBlock([0, 11], [1, 21], pt), lineBlock([0, 11], [2, 20], pt), lineBlock([0, 11], [2, 5], pt), lineBlock([0, 11], [1, 22], pt)];
    const c = setup({ content, pages: { [PAGE1]: devicePage({ uuid: OTHER, author: 2, extra }) } });
    const orig = Buffer.from(c.file(DOC, RM1));
    const before = parseRm(orig).strokes.length;
    expect(await write()).toMatchObject({ authorSource: "lines", verified: true });
    const mine = parseRm(c.file(DOC, RM1)).strokes.slice(before);
    const rebuilt = encodeLinesAppend([0, 11], 2, 23, mine.map((st) => st.points.map((p) => ({ x: p.x, y: p.y }))));
    expect(c.file(DOC, RM1).subarray(orig.length).toString("hex")).toBe(rebuilt.toString("hex"));
  });

  it("W16e: a deleted line block counts for the line author", async () => {
    const content = { fileType: "notebook", cPages: { pages: [{ id: PAGE1, idx: { value: "a" } }], uuids: [{ first: AUTHOR, second: 1 }] } };
    // deleted run of 3 starting at [2,30]; the only live line is [1,21]
    const deleted = block(
      0x05,
      2,
      Buffer.concat([taggedId(1, [0, 11]), taggedId(2, [2, 30]), taggedId(3, [0, 0]), taggedId(4, [0, 0]), taggedU32(5, 3)]),
    );
    const c = setup({ content, pages: { [PAGE1]: devicePage({ uuid: OTHER, author: 2, lineAuthor: 1, strokes: [bar(0, 8, 0)], extra: [deleted] }) } });
    const orig = Buffer.from(c.file(DOC, RM1));
    const before = parseRm(orig).strokes.length;
    expect(await write()).toMatchObject({ authorSource: "lines", verified: true });
    const mine = parseRm(c.file(DOC, RM1)).strokes.slice(before);
    const rebuilt = encodeLinesAppend([0, 11], 2, 33, mine.map((st) => st.points.map((p) => ({ x: p.x, y: p.y }))));
    expect(c.file(DOC, RM1).subarray(orig.length).toString("hex")).toBe(rebuilt.toString("hex"));
  });

  it("W16f: a mismatched content second still writes as the registered line author; a line block without an item id is unsupported", async () => {
    const content = { fileType: "notebook", cPages: { pages: [{ id: PAGE1, idx: { value: "a" } }], uuids: [{ first: AUTHOR, second: 2 }] } };
    setup({ content, pages: { [PAGE1]: devicePage({ strokes: [bar(0, 8, 0)] }) } });
    expect(await write()).toMatchObject({ authorSource: "lines", verified: true });
    const broken = block(0x05, 2, taggedId(1, [0, 11]));
    setup({ pages: { [PAGE1]: devicePage({ extra: [broken] }) } });
    await expect(write()).rejects.toMatchObject({ message: "unsupported page" });
  });

  it("W16c: no author block and line author 1 writes as author 1; the content uuid wins when registered", async () => {
    const strokes = [bar(0, 8, 0)];
    setup({ pages: { [PAGE1]: devicePage({ noAuthorBlock: true, strokes }) } });
    expect(await write()).toMatchObject({ authorSource: "lines", verified: true });
    setup();
    expect(await write()).toMatchObject({ authorSource: "content", verified: true });
    setup({ pages: { [PAGE1]: devicePage({ noAuthorBlock: true }) } });
    await expect(write()).rejects.toMatchObject({
      message: "page author not registered (authorBlock: no, authors: 0, contentAuthors: 1, lineAuthor: none)",
    });
  });

  it("W17: layer existing (default) appends only line blocks under the last line's parent", async () => {
    const c = setup();
    const orig = Buffer.from(c.file(DOC, RM1));
    const res = await write();
    const next = c.file(DOC, RM1);
    expect(res).toMatchObject({ layer: "existing", verified: true, restored: false });
    expect(next.subarray(0, orig.length).equals(orig)).toBe(true);
    const mine = parseRm(next).strokes.slice(1);
    expect(mine).toHaveLength(res.newStrokes);
    // ids start right after the page's highest counter (20), under layer 0:11
    const rebuilt = encodeLinesAppend([0, 11], 1, 21, mine.map((st) => st.points.map((p) => ({ x: p.x, y: p.y }))));
    expect(next.subarray(orig.length).toString("hex")).toBe(rebuilt.toString("hex"));
  });

  it("W17: layer new adds the layer blocks and says so", async () => {
    const c = setup();
    const orig = Buffer.from(c.file(DOC, RM1));
    const res = await write({ layer: "new" });
    const tail = c.file(DOC, RM1).subarray(orig.length);
    expect(res).toMatchObject({ layer: "new", verified: true });
    expect([tail[7], tail.readUInt32LE(0) + 8 < tail.length ? tail[8 + tail.readUInt32LE(0) + 7] : 0]).toEqual([0x01, 0x02]);
  });

  it("W17: layer existing refuses a page with no line block, layer new writes it; no backup for a refusal", async () => {
    const c = setup({ pages: { [PAGE1]: devicePage() } });
    await expect(write()).rejects.toMatchObject({ code: "invalid_input", message: "page has no ink layer; use layer new" });
    expect(c.puts()).toHaveLength(0);
    expect(blobCalls.filter((b) => b.op === "put")).toHaveLength(0);
    expect(events("backed_up")).toHaveLength(0);
    expect(await write({ layer: "new" })).toMatchObject({ layer: "new", verified: true });
  });

  it("W17b: refuses a write that would leave the page over the stroke cap; exactly the cap is allowed", async () => {
    setup();
    const n = (await write()).newStrokes as number;
    const crowded = (existing: number) =>
      setup({ pages: { [PAGE1]: devicePage({ strokes: Array.from({ length: existing }, () => dot(0, 100)) }) } });
    crowded(MAX_PAGE_STROKES - n);
    expect(await write()).toMatchObject({ originalStrokes: MAX_PAGE_STROKES - n, totalStrokes: MAX_PAGE_STROKES, verified: true });
    blobCalls.length = 0;
    logs.length = 0;
    const c = crowded(MAX_PAGE_STROKES - n + 1);
    const before = c.root();
    await expect(write()).rejects.toMatchObject({
      code: "invalid_input",
      message: `page would have ${MAX_PAGE_STROKES + 1} strokes, over the ${MAX_PAGE_STROKES} stroke limit; nothing written`,
    });
    expect(c.puts()).toHaveLength(0);
    expect(c.root()).toEqual(before);
    expect(blobCalls.filter((b) => b.op === "put")).toHaveLength(0);
    expect(events("backed_up")).toHaveLength(0);
  });

  it("W18: past the deadline nothing is committed", async () => {
    const c = setup();
    const t0 = Date.now();
    let clock = t0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      const l = JSON.parse(String(line));
      logs.push(l);
      if (l.outcome === "backed_up") clock = t0 + 151_000;
    });
    await expect(write()).rejects.toMatchObject({ code: "unavailable", message: expect.stringContaining("deadline; nothing committed; backupId ") });
    expect(c.puts()).toHaveLength(0);
    expect(events("deadline")).toEqual([expect.objectContaining({ backupId: events("backed_up")[0].backupId })]);
  });

  it("W19: a read-back that throws once is retried; a render failure afterwards only drops nonWhiteAfter", async () => {
    const c = setup();
    let hash = "";
    let failed = 0;
    c.state.intercept = (req) => {
      if (req.method === "PUT" && req.headers.get("rm-filename") === RM1) hash = sha256(req.body);
      if (req.method === "GET" && hash && req.url.endsWith(`/${hash}`) && failed++ < 1) return new Response("", { status: 500 });
      return undefined;
    };
    vi.mocked(nonWhitePixels).mockResolvedValueOnce(1).mockRejectedValueOnce(new Error("boom"));
    const res = await write();
    expect(failed).toBe(2);
    expect(res).toMatchObject({ verified: true, restored: false, nonWhiteAfter: null, nonWhiteBefore: 1 });
  });

  it("W19b: a render that throws only in verify (too large) keeps the write and drops nonWhiteAfter", async () => {
    setup();
    const real = await vi.importActual<typeof import("@/lib/rm")>("@/lib/rm");
    vi.mocked(strokesToSvg)
      .mockImplementationOnce(real.strokesToSvg)
      .mockImplementationOnce(() => {
        throw new RmError("too-large");
      });
    expect(await write()).toMatchObject({ verified: true, restored: false, nonWhiteAfter: null });
  });

  it("W19c: writePage itself refuses a document that is not allowlisted, before any read", async () => {
    const c = setup();
    const build = vi.fn();
    await expect(
      writePage("write_page_text", { id: OTHER, page: 1 }, build, () => ({ ok: true, svg: () => "" }), () => ({})),
    ).rejects.toThrow();
    expect(build).not.toHaveBeenCalled();
    expect(c.puts()).toEqual([]);
  });

  it("W19: a read-back that keeps throwing is an error and restores", async () => {
    const c = setup();
    let hash = "";
    c.state.intercept = (req) => {
      if (req.method === "PUT" && req.headers.get("rm-filename") === RM1) hash = sha256(req.body);
      if (req.method === "GET" && hash && req.url.endsWith(`/${hash}`)) return new Response("", { status: 500 });
      return undefined;
    };
    expect(await write()).toMatchObject({ verified: false, restored: true, reason: "error" });
  });

  it("W12: a failed verification restores the document line", async () => {
    const c = setup();
    const lineBefore = line(c, DOC);
    const otherLine = line(c, OTHER);
    tamperReadBack(c);
    const res = await write();
    expect(res).toMatchObject({ verified: false, restored: true, restoreVerified: true, reason: "error", nonWhiteAfter: null });
    expect(line(c, DOC)).toEqual(lineBefore);
    expect(line(c, OTHER)).toEqual(otherLine);
    expect(events("verify_failed")).toHaveLength(1);
    expect(events("restored")).toHaveLength(1);
  });

  it("W12: bytes that parse but differ fail the comparison", async () => {
    const c = setup();
    const orig = Buffer.from(c.file(DOC, RM1));
    let hash = "";
    c.state.intercept = (req) => {
      if (req.method === "PUT" && req.headers.get("rm-filename") === RM1) hash = sha256(req.body);
      if (req.method === "GET" && hash && req.url.endsWith(`/${hash}`)) return new Response(new Uint8Array(orig));
      return undefined;
    };
    const res = await write();
    expect(res).toMatchObject({ verified: false, restored: true, reason: "mismatch", prefixIdentical: true });
  });

  it("W13: the root advancing on another doc still verifies", async () => {
    const c = setup();
    c.state.intercept = (req, n) => {
      if (req.method === "GET" && req.url === ROOT_GET_URL && n === 3) c.tabletWrite(OTHER, `${OTHER}.content`, '{"y":2}');
      return undefined;
    };
    const res = await write();
    expect(res).toMatchObject({ verified: true, restored: false });
    expect(res.newRootHash).not.toBe(c.state.hash);
  });

  it("W14: a doc changed by the tablet after our commit is not restored", async () => {
    const c = setup();
    c.state.intercept = (req, n) => {
      if (req.method === "GET" && req.url === ROOT_GET_URL && n === 3) c.tabletWrite(DOC, RM1, tabletPage);
      return undefined;
    };
    const res = await write();
    expect(res).toMatchObject({ verified: false, restored: false, restoreVerified: null, reason: "doc_changed", prefixIdentical: false });
    expect(rootPuts(c)).toHaveLength(1);
    expect(c.file(DOC, RM1).equals(tabletPage)).toBe(true);
    expect(logs.filter((l) => l.reason === "doc_changed")).toHaveLength(1);
  });

  it("W15: a failed verification whose restore hits two 412s reports not restored", async () => {
    const c = setup();
    tamperReadBack(c, () => {
      c.state.conflicts = 2;
    });
    const res = await write();
    expect(res).toMatchObject({ verified: false, restored: false, restoreVerified: null });
    expect(events("restore_failed")).toHaveLength(1);
  });

  it("W16: input refusals", async () => {
    const refused = async (opts: Parameters<typeof notebook>[0], message: string, extra: Partial<Parameters<typeof write>[0]> = {}) => {
      setup(opts);
      await expect(write(extra)).rejects.toMatchObject({ code: expect.any(String), message });
    };
    await refused({}, "invalid page", { page: 5 });
    await refused({ pages: { [PAGE1]: undefined } }, "page has no ink file");
    await refused({ pages: { [PAGE1]: writeLegacyRm(5, [[]]) } }, "unsupported page");
    await refused({ pages: { [PAGE1]: Buffer.from("junk") } }, "unsupported page");
    await refused({ content: { fileType: "notebook" }, pages: { [PAGE1]: devicePage() } }, "page author not registered (authorBlock: yes, authors: 1, contentAuthors: 0, lineAuthor: none)");
    const withUuid = (second?: number) => ({
      fileType: "notebook",
      cPages: { pages: [{ id: PAGE1, idx: { value: "a" } }], uuids: [{ first: AUTHOR, second }] },
    });
    await refused({ content: withUuid(2), pages: { [PAGE1]: devicePage() } }, "page author not registered (authorBlock: yes, authors: 1, contentAuthors: 1, lineAuthor: none)");
    await refused({ content: withUuid(), pages: { [PAGE1]: devicePage({ uuid: OTHER }) } }, "page author not registered (authorBlock: yes, authors: 1, contentAuthors: 1, lineAuthor: none)");
    await refused({ content: withUuid(0), pages: { [PAGE1]: devicePage({ author: 0 }) } }, "page author not registered (authorBlock: yes, authors: 1, contentAuthors: 1, lineAuthor: none)");
    const mismatch = { content: withUuid(), pages: { [PAGE1]: devicePage({ uuid: OTHER, lineAuthor: 0, author: 0, strokes: [bar(0, 8, 0)] }) } };
    await refused(mismatch, "page author not registered (authorBlock: yes, authors: 1, contentAuthors: 1, lineAuthor: 0)");
    const unregistered = { content: withUuid(), pages: { [PAGE1]: devicePage({ uuid: OTHER, lineAuthor: 3, strokes: [bar(0, 8, 0)] }) } };
    await refused(unregistered, "page author not registered (authorBlock: yes, authors: 1, contentAuthors: 1, lineAuthor: 3)");
    const wall: ReturnType<typeof bar>[] = [];
    for (let y = 0; y <= 1872; y += 40) wall.push(bar(-700, 700, y));
    await refused({ pages: { [PAGE1]: devicePage({ strokes: wall }) } }, "no empty space on page; pass region");
    await refused({ pages: { [PAGE1]: devicePage({ text: "typed" }) } }, "page has typed text; pass region");
    for (const text of ["badé", "   "]) {
      const c = setup();
      await expect(write({ text })).rejects.toMatchObject({ code: "invalid_input" });
      expect(c.requests).toHaveLength(0);
    }
    const c = setup();
    await expect(write({ id: OTHER })).rejects.toMatchObject({ message: "document not enabled for stroke writes" });
    expect(c.requests).toHaveLength(0);
    expect(c.puts()).toHaveLength(0);
  });

  it("W16: a render failure before the commit writes nothing; so does a failed self-check", async () => {
    const c = setup();
    vi.mocked(nonWhitePixels).mockRejectedValueOnce(new Error("boom"));
    await expect(write()).rejects.toMatchObject({ code: "unavailable", message: "render failed" });
    expect(c.puts()).toHaveLength(0);
    const real = (await vi.importActual<typeof import("@/lib/rm")>("@/lib/rm")).parseRm;
    const limit = c.file(DOC, RM1).length;
    vi.mocked(parseRm).mockImplementation((b) => {
      const r = real(b);
      return b.length > limit ? { ...r, strokes: r.strokes.slice(1) } : r;
    });
    await expect(write()).rejects.toMatchObject({ code: "unavailable", message: "encode self-check failed" });
    expect(c.puts()).toHaveLength(0);
    vi.mocked(parseRm).mockImplementation(real);
  });

  it("writes into a region", async () => {
    setup();
    const res = await write({ region: { x: -300, y: 900, width: 600, height: 300 } });
    expect(res.bbox.x).toBeGreaterThan(-305);
    expect(res.bbox.y).toBeGreaterThan(895);
  });
});

describe("restore_document", () => {
  it("R1: puts back only this document's line, keeping later changes elsewhere", async () => {
    const c = setup();
    const lineBefore = line(c, DOC);
    const res = await write();
    c.tabletWrite(OTHER, `${OTHER}.content`, '{"z":3}');
    const otherNow = line(c, OTHER);
    const oldRoot = c.state.hash;
    const out = await restoreDocument(res.backupId);
    expect(out).toMatchObject({ restored: true, docId: DOC });
    expect(line(c, DOC)).toEqual(lineBefore);
    expect(line(c, OTHER)).toEqual(otherNow);
    expect(c.state.hash).not.toBe(oldRoot);
    expect(events("restored")).toHaveLength(1);
  });

  it("R2 and R3: one 412 retries, two give up", async () => {
    const c = setup();
    const { backupId } = await backupDocument(DOC);
    c.tabletWrite(DOC, RM1, tabletPage);
    c.state.conflicts = 1;
    expect((await restoreDocument(backupId)).restored).toBe(true);
    c.tabletWrite(DOC, RM1, tabletPage);
    c.state.conflicts = 2;
    await expect(restoreDocument(backupId)).rejects.toMatchObject({ status: 412, message: "generation conflict; restore not committed" });
  });

  it("R4: a document no longer in the root is not_found", async () => {
    setup();
    const { backupId } = await backupDocument(DOC);
    fakeCloud([other]);
    await expect(restoreDocument(backupId)).rejects.toMatchObject({ code: "not_found", message: "document no longer in root" });
  });

  it("R5: bad ids and manifests", async () => {
    setup();
    await expect(restoreDocument("nope")).rejects.toMatchObject({ code: "invalid_input" });
    const missing = "20260101T000000Z-" + "0".repeat(8) + "-0000-0000-0000-" + "0".repeat(12);
    await expect(restoreDocument(missing)).rejects.toMatchObject({ code: "not_found" });
    blobStore.set(`backups/${missing}/manifest.json`, Buffer.from("{"));
    await expect(restoreDocument(missing)).rejects.toMatchObject({ code: "unavailable", message: "unreadable backup" });
    blobStore.set(`backups/${missing}/manifest.json`, Buffer.from("{}"));
    await expect(restoreDocument(missing)).rejects.toMatchObject({ message: "unreadable backup" });
    const { backupId } = await backupDocument(DOC);
    const copy = blobStore.get(`backups/${backupId}/manifest.json`)!;
    blobStore.set(`backups/${missing}/manifest.json`, copy);
    await expect(restoreDocument(missing)).rejects.toMatchObject({ message: "unreadable backup" });
  });

  it("R6: a manifest doc that is no longer allowed is refused before any cloud call", async () => {
    const c = setup();
    const { backupId } = await backupDocument(DOC);
    process.env.REMARKCP_STROKE_WRITE_IDS = "someone-else";
    c.requests.length = 0;
    await expect(restoreDocument(backupId)).rejects.toMatchObject({ code: "invalid_input" });
    expect(c.requests).toHaveLength(0);
  });

  it("R7: missing and tampered backup blobs", async () => {
    const c = setup();
    const { backupId, docSchemaHash } = await backupDocument(DOC);
    const rm = c.docFiles(DOC).find((f) => f.id === RM1)!.hash;
    const key = `backups/${backupId}/blobs`;
    const saved = blobStore.get(`${key}/${rm}`)!;
    blobStore.delete(`${key}/${rm}`);
    await expect(restoreDocument(backupId)).rejects.toMatchObject({ message: "backup blob missing" });
    blobStore.set(`${key}/${rm}`, Buffer.from("tampered"));
    await expect(restoreDocument(backupId)).rejects.toMatchObject({ message: "blob hash mismatch" });
    blobStore.set(`${key}/${rm}`, saved);
    blobStore.set(`${key}/${docSchemaHash}`, Buffer.from("3\n"));
    await expect(restoreDocument(backupId)).rejects.toMatchObject({ message: "blob hash mismatch" });
  });

  it("R-guard: a guarded restore does nothing when the document line is not the expected one", async () => {
    const c = setup();
    const { backupId } = await backupDocument(DOC);
    c.tabletWrite(DOC, RM1, tabletPage);
    c.requests.length = 0;
    const out = await restoreDocument(backupId, { expectDocHash: "0".repeat(64) });
    expect(out).toMatchObject({ restored: false, reason: "doc_changed" });
    expect(rootPuts(c)).toHaveLength(0);
  });

  it("R8: a document already at the backup line is not rewritten", async () => {
    const c = setup();
    const { backupId } = await backupDocument(DOC);
    const out = await restoreDocument(backupId);
    expect(out).toMatchObject({ restored: true, alreadyCurrent: true });
    expect(rootPuts(c)).toHaveLength(0);
  });

  it("R9: a v4 docSchema is re-uploaded under the same hash", async () => {
    const c = setup({ schema: "4" });
    const { backupId, docSchemaHash } = await backupDocument(DOC);
    c.tabletWrite(DOC, RM1, tabletPage);
    await restoreDocument(backupId);
    expect(line(c, DOC).hash).toBe(docSchemaHash);
  });

  it("R10: a restore that is not visible afterwards reports verified false", async () => {
    const c = setup();
    const { backupId } = await backupDocument(DOC);
    c.tabletWrite(DOC, RM1, tabletPage);
    const old = { hash: c.state.hash, generation: c.state.generation };
    let put = false;
    c.state.intercept = (req) => {
      if (req.method === "PUT" && req.url === ROOT_PUT_URL) put = true;
      if (put && req.method === "GET" && req.url === ROOT_GET_URL) return Response.json(old);
      return undefined;
    };
    expect(await restoreDocument(backupId)).toMatchObject({ restored: true, verified: false });
    expect(events("restored_unverified")).toHaveLength(1);
  });

  it("restoring without storage configured is refused", async () => {
    setup();
    delete process.env.BLOB_STORE_ID;
    const id = "20260101T000000Z-" + "0".repeat(8) + "-0000-0000-0000-" + "0".repeat(12);
    await expect(restoreDocument(id)).rejects.toMatchObject({ code: "unconfigured" });
  });
});
