import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemarkableError, resetRemarkableClient } from "@/lib/remarkable";
import { writePageText } from "@/lib/remarkable/text-write";
import { parseRm } from "@/lib/rm";
import { nonWhitePixels } from "@/lib/rm/png";
import { ROOT_GET_URL, ROOT_PUT_URL, fakeCloud, sha256, type Seed } from "./fake-cloud";
import { blobStore, resetBlob } from "./fake-blob";
import { DOC, OTHER, PAGE1, PAGE2, bar, devicePage, notebook } from "./device-page";
import { emptyRootText, writeRm } from "./rm-write";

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

const other: Seed = { id: OTHER, meta: { visibleName: "Other", type: "DocumentType" }, files: { [`${OTHER}.content`]: "{}" } };
const setup = (opts: Parameters<typeof notebook>[0] = {}) => fakeCloud([notebook(opts), other]);
type Cloud = ReturnType<typeof setup>;
const rootPuts = (c: Cloud) => c.puts().filter((r) => r.url === ROOT_PUT_URL);
const manifests = () => [...blobStore.keys()].filter((k) => k.endsWith("/manifest.json"));
// the root line type field is rewritten to 0 by every root write (existing behaviour), so it is not compared
const line = (c: Cloud, id: string) => {
  const { type, ...rest } = c.root().find((r) => r.id === id)!;
  void type;
  return rest;
};
const events = (outcome: string) => logs.filter((l) => l.outcome === outcome);
const write = (extra: Partial<Parameters<typeof writePageText>[0]> = {}) =>
  writePageText({ id: DOC, page: 1, text: "Hello\nworld", ...extra });
const tabletPage = devicePage({ strokes: [bar(-300, -100, 400), bar(100, 200, 500)] });

// The page read back after the commit is replaced by other bytes.
const replaceReadBack = (c: Cloud, bytes: () => Uint8Array) => {
  let hash = "";
  c.state.intercept = (req) => {
    if (req.method === "PUT" && req.headers.get("rm-filename") === RM1) hash = sha256(req.body);
    if (req.method === "GET" && hash && req.url.endsWith(`/${hash}`)) return new Response(new Uint8Array(bytes()));
    return undefined;
  };
};

describe("write_page_text", () => {
  it("X1: appends one text block, keeps every old byte, verifies and logs without the text", async () => {
    const c = setup();
    const orig = Buffer.from(c.file(DOC, RM1));
    const otherLine = line(c, OTHER);
    const res = await write({ expectedPageHash: sha256(orig) });
    const next = c.file(DOC, RM1);
    expect(next.subarray(0, orig.length).equals(orig)).toBe(true);
    expect(next.length).toBeGreaterThan(orig.length);
    const page = parseRm(next);
    expect(page.rootText).toMatchObject({ x: -468, y: 234, width: 936 });
    expect(page.text).toBe("Hello\nworld");
    expect(res).toMatchObject({
      pageId: PAGE1,
      attempts: 1,
      chars: 11,
      paragraphs: 2,
      lines: 2,
      pos: { x: -468, y: 234, width: 936 },
      prefixIdentical: true,
      verified: true,
      restored: false,
      restoreVerified: null,
      authorSource: "content",
      oldPageHash: sha256(orig),
      newPageHash: sha256(next),
      newRootHash: c.state.hash,
      generation: c.state.generation,
    });
    expect(res.nonWhiteAfter!).toBeGreaterThan(res.nonWhiteBefore);
    expect(res.bbox.height).toBeGreaterThan(0);
    expect(line(c, OTHER)).toEqual(otherLine);
    expect(blobStore.has(`backups/${res.backupId}/manifest.json`)).toBe(true);
    expect(logs[0]).toMatchObject({ event: "remarkcp_stroke_write", tool: "write_page_text", docId: DOC });
    expect(JSON.stringify(logs)).not.toContain("Hello");
  });

  it("X2: ids start above the page's highest counter, as the page's author", async () => {
    const c = setup({ pages: { [PAGE1]: tabletPage } });
    await write({ text: "Hi" });
    const next = c.file(DOC, RM1);
    const tail = next.subarray(tabletPage.length);
    // strokes use counters 20 and 21, so the style stamp is 1:22 and the text item 1:23
    expect(tail.includes(Buffer.from([0x1f, 0x01, 22]))).toBe(true);
    expect(tail.includes(Buffer.from([0x2f, 0x01, 23]))).toBe(true);
  });

  it("X3: allowlist, page and input refusals write nothing", async () => {
    const c = setup();
    await expect(write({ id: OTHER })).rejects.toMatchObject({ message: "document not enabled for stroke writes" });
    await expect(write({ text: "café" })).rejects.toMatchObject({ code: "invalid_input", message: "unsupported character at position 3" });
    expect(c.requests).toHaveLength(0);
    await expect(write({ page: 9 })).rejects.toMatchObject({ message: "invalid page" });
    expect(c.puts()).toHaveLength(0);
    expect(blobStore.size).toBe(0);
  });

  it("X4: refusals from the page itself write no backup", async () => {
    const refused = async (opts: Parameters<typeof notebook>[0], message: string) => {
      const c = setup(opts);
      await expect(write()).rejects.toMatchObject({ code: expect.any(String), message });
      expect(c.puts()).toHaveLength(0);
      expect(blobStore.size).toBe(0);
    };
    await refused({ pages: { [PAGE1]: undefined } }, "page has no ink file");
    await refused({ pages: { [PAGE1]: Buffer.from("junk") } }, "unsupported page");
    const typed = "page already has typed text; write_page_text only adds text to a page without any";
    await refused({ pages: { [PAGE1]: devicePage({ text: "typed" }) } }, typed);
    await refused({ pages: { [PAGE1]: devicePage({ extra: [emptyRootText()] }) } }, typed);
    await refused({ pages: { [PAGE1]: Buffer.from(writeRm({ paragraphs: [{ text: "x" }] })) } }, "unsupported page");
    const wall: ReturnType<typeof bar>[] = [];
    for (let y = 0; y <= 1872; y += 40) wall.push(bar(-700, 700, y));
    await refused({ pages: { [PAGE1]: devicePage({ strokes: wall }) } }, "no empty space on page; pass region");
  });

  it("X5: a region is used as given", async () => {
    const c = setup();
    const res = await write({ region: { x: -300, y: 900, width: 600, height: 300 } });
    expect(res.pos).toMatchObject({ x: -300, width: 600 });
    expect(parseRm(c.file(DOC, RM1)).rootText).toMatchObject({ x: -300, width: 600 });
  });

  it("X6: a root change on another doc retries; a page change retries on the new bytes", async () => {
    const c = setup();
    c.state.intercept = (req, n) => {
      if (req.method === "GET" && req.url === ROOT_GET_URL && n === 2) c.tabletWrite(DOC, RM1, tabletPage);
      return undefined;
    };
    const res = await write();
    expect(res.attempts).toBe(2);
    expect(c.file(DOC, RM1).subarray(0, tabletPage.length).equals(tabletPage)).toBe(true);
    expect(manifests()).toHaveLength(2);
    expect(events("root_changed")).toHaveLength(1);
  });

  it("X7: expectedPageHash aborts on a different page; 412s retry then give up", async () => {
    const c = setup();
    await expect(write({ expectedPageHash: "0".repeat(64) })).rejects.toMatchObject({ message: "page changed" });
    expect(c.puts()).toHaveLength(0);
    c.state.conflicts = 1;
    expect((await write()).attempts).toBe(2);
    const d = setup();
    d.state.conflicts = 3;
    await expect(write()).rejects.toMatchObject({ status: 412, message: expect.stringContaining("nothing committed after 3 attempts") });
    expect(events("gave_up")).toHaveLength(1);
    expect(rootPuts(d)).toHaveLength(3);
  });

  it("X8: past the deadline nothing is committed", async () => {
    const c = setup();
    const t0 = Date.now();
    let clock = t0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      const l = JSON.parse(String(line));
      logs.push(l);
      if (l.outcome === "backed_up") clock = t0 + 151_000;
    });
    await expect(write()).rejects.toMatchObject({ message: expect.stringContaining("deadline; nothing committed; backupId ") });
    expect(c.puts()).toHaveLength(0);
  });

  it("X9: a lost acknowledgement that landed is verified; one that did not land fails with the backupId", async () => {
    const c = setup();
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await real(input, init);
      if (String(input) === ROOT_PUT_URL) throw new TypeError("network down");
      return res;
    });
    expect(await write()).toMatchObject({ verified: true, restored: false, generation: c.state.generation });
    vi.unstubAllGlobals();
    setup();
    const real2 = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === ROOT_PUT_URL) throw new TypeError("network down");
      return real2(input, init);
    });
    await expect(write()).rejects.toMatchObject({ message: expect.stringContaining("; backupId ") });
  });

  it("X10: a read-back with different text fails and restores the document line", async () => {
    const c = setup();
    const before = c.root().find((r) => r.id === DOC)!.hash;
    // serve the old bytes instead of the new page
    const orig = Buffer.from(c.file(DOC, RM1));
    replaceReadBack(c, () => orig);
    const res = await write();
    expect(res).toMatchObject({ verified: false, restored: true, restoreVerified: true, reason: "mismatch", prefixIdentical: true, nonWhiteAfter: null });
    expect(c.root().find((r) => r.id === DOC)!.hash).toBe(before);
    expect(events("verify_failed")).toHaveLength(1);
  });

  it("X11: unparseable read-back bytes are an error and restore; a moved doc is not restored", async () => {
    const c = setup();
    replaceReadBack(c, () => Buffer.from("tampered"));
    expect(await write()).toMatchObject({ verified: false, restored: true, reason: "error" });
    const d = setup();
    d.state.intercept = (req, n) => {
      if (req.method === "GET" && req.url === ROOT_GET_URL && n === 3) d.tabletWrite(DOC, RM1, tabletPage);
      return undefined;
    };
    expect(await write()).toMatchObject({ verified: false, restored: false, reason: "doc_changed" });
  });

  it("X12: same strokes but other text is a mismatch (the page the tablet would re-author)", async () => {
    const c = setup();
    const base = Buffer.from(c.file(DOC, RM1));
    replaceReadBack(c, () => Buffer.concat([base, Buffer.from(writeRm({ paragraphs: [{ text: "other" }] }).subarray(43))]));
    expect(await write()).toMatchObject({ verified: false, reason: "mismatch" });
  });

  it("X13: a render failure before the commit, or a failed self-check, writes nothing", async () => {
    const c = setup();
    vi.mocked(nonWhitePixels).mockRejectedValueOnce(new Error("boom"));
    await expect(write()).rejects.toMatchObject({ code: "unavailable", message: "render failed" });
    expect(c.puts()).toHaveLength(0);
    const real = (await vi.importActual<typeof import("@/lib/rm")>("@/lib/rm")).parseRm;
    const limit = c.file(DOC, RM1).length;
    vi.mocked(parseRm).mockImplementation((b) => {
      const r = real(b);
      return b.length > limit ? { ...r, rootText: null } : r;
    });
    await expect(write()).rejects.toMatchObject({ code: "unavailable", message: "encode self-check failed" });
    vi.mocked(parseRm).mockImplementation((b) => {
      const r = real(b);
      return b.length > limit ? { ...r, strokes: [] } : r;
    });
    await expect(write()).rejects.toBeInstanceOf(RemarkableError);
    expect(c.puts()).toHaveLength(0);
    vi.mocked(parseRm).mockImplementation(real);
  });

  it("X14: the author falls back to the page's line author; a second page is untouched", async () => {
    const c = setup({ content: { fileType: "notebook", cPages: { pages: [{ id: PAGE1, idx: { value: "a" } }, { id: PAGE2, idx: { value: "b" } }] } } });
    expect((await write()).authorSource).toBe("lines");
    expect(c.file(DOC, `${DOC}/${PAGE2}.rm`).equals(Buffer.from(devicePage()))).toBe(true);
  });
});
