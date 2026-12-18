import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkConnection,
  exchangeUserToken,
  listDocumentFiles,
  listFolder,
  listLibrary,
  pageIdsFromContent,
  readDocument,
  registerDevice,
  renderPage,
  resetRemarkableClient,
  searchDocuments,
  type Document,
  type FileEntry,
} from "@/lib/remarkable";
import { fakeCloud, FILES_URL, USER_TOKEN_URL } from "./fake-cloud";
import { PDFDocument } from "pdf-lib";
import { writeLegacyRm, writeRm } from "./rm-write";

const ID = "11111111-1111-1111-1111-111111111111";
const META = { visibleName: "Doc", type: "DocumentType", parent: "", lastModified: "1700000000000" };

beforeEach(() => {
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  resetRemarkableClient();
});

afterEach(() => {
  resetRemarkableClient();
  delete process.env.REMARKABLE_TOKEN;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const seed = (files?: Record<string, string | Uint8Array>, meta: Record<string, unknown> | string = META) =>
  fakeCloud([{ id: ID, meta, files }]);

describe("token and transport errors", () => {
  it("maps a network failure to unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    await expect(exchangeUserToken()).rejects.toMatchObject({ code: "unavailable" });
  });

  it("rejects empty tokens from the cloud", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("  \n")));
    await expect(registerDevice("abcd1234")).rejects.toMatchObject({ code: "unavailable" });
    await expect(exchangeUserToken()).rejects.toMatchObject({ code: "unavailable" });
  });

  it("rejects a blob hash that is not 64 hex chars without a request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(listDocumentFiles("../x", ID)).rejects.toMatchObject({ code: "unavailable" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("checkConnection reports the error class, and unavailable for unknown errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401 })));
    await expect(checkConnection()).resolves.toEqual({ connected: false, error: "unauthorized" });
    resetRemarkableClient();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, text: () => Promise.reject(new Error("boom")) })),
    );
    await expect(checkConnection()).resolves.toEqual({ connected: false, error: "unavailable" });
    resetRemarkableClient();
    seed();
    await expect(checkConnection()).resolves.toEqual({ connected: true, error: null });
  });

  it("rejects a root that is not JSON", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(url === USER_TOKEN_URL ? "t" : "<html>")));
    await expect(listLibrary()).rejects.toMatchObject({ code: "unavailable" });
  });

  it("rejects a root without a hash", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      new Response(url === USER_TOKEN_URL ? "t" : JSON.stringify({ generation: 1 })),
    ));
    await expect(listLibrary()).rejects.toMatchObject({ code: "unavailable" });
  });
});

// serve `override[hash]` instead of the fake cloud's blob for that hash
function tamper(cloud: ReturnType<typeof fakeCloud>, override: Record<string, Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const hit = Object.entries(override).find(([hash]) => url === `${FILES_URL}/${hash}`);
      return hit ? hit[1].clone() : cloud.fetchMock(url, init);
    }),
  );
}

const docHash = (cloud: ReturnType<typeof fakeCloud>) => cloud.root().find((row) => row.id === ID)!.hash;
const metaHash = (cloud: ReturnType<typeof fakeCloud>) =>
  cloud.docFiles(ID).find((row) => row.id === `${ID}.metadata`)!.hash;

describe("listLibrary leniency", () => {
  it("skips a document whose index cannot be parsed", async () => {
    const cloud = seed();
    tamper(cloud, { [docHash(cloud)]: new Response("9\n") });
    await expect(listLibrary()).resolves.toEqual({ documents: [], complete: false });
  });

  it("skips a document whose index has no metadata file", async () => {
    const cloud = seed();
    tamper(cloud, { [docHash(cloud)]: new Response("3\n") });
    await expect(listLibrary()).resolves.toEqual({ documents: [], complete: false });
  });

  it("skips a document whose metadata blob is 404 but fails on other errors", async () => {
    const cloud = seed();
    tamper(cloud, { [metaHash(cloud)]: new Response("", { status: 404 }) });
    await expect(listLibrary()).resolves.toEqual({ documents: [], complete: false });
    resetRemarkableClient();
    tamper(cloud, { [metaHash(cloud)]: new Response("", { status: 500 }) });
    await expect(listLibrary()).rejects.toMatchObject({ code: "unavailable", status: 500 });
  });

  it("falls back to defaults for malformed metadata fields", async () => {
    seed(undefined, { visibleName: 5, type: 5, parent: 5, lastModified: "soon" });
    await expect(listLibrary()).resolves.toMatchObject({
      complete: true,
      documents: [{ id: ID, name: ID, type: "DocumentType", parent: "", lastModified: null, fileType: "notebook" }],
    });
  });
});

const doc = (id: string, name: string, over: Partial<Document> = {}): Document => ({
  id,
  hash: "",
  name,
  type: "DocumentType",
  parent: "",
  lastModified: null,
  fileType: "notebook",
  files: [],
  ...over,
});

describe("listing and searching", () => {
  const docs = [
    doc("d1", "b doc"),
    doc("f1", "b folder", { type: "CollectionType", fileType: "" }),
    doc("d2", "a doc"),
    doc("f2", "a folder", { type: "CollectionType", fileType: "" }),
  ];

  it("lists folders first, then documents, each by name", () => {
    expect(listFolder(docs).map((row) => row.name)).toEqual(["a folder", "b folder", "a doc", "b doc"]);
    expect(listFolder([docs[0], docs[1]]).map((row) => row.name)).toEqual(["b folder", "b doc"]);
    expect(listFolder([docs[1], docs[0]]).map((row) => row.name)).toEqual(["b folder", "b doc"]);
  });

  it("treats a repeated slash as the root and rejects a document id as a folder", () => {
    expect(listFolder(docs, "//")).toHaveLength(4);
    expect(() => listFolder(docs, "d1")).toThrow(expect.objectContaining({ code: "not_found" }));
  });

  it("filters search by type and ranks exact, prefix, then substring, folders first", () => {
    const all = [...docs, doc("d3", "my a"), doc("f3", "a", { type: "CollectionType", fileType: "" }), doc("d4", "a")];
    expect(searchDocuments(all, "a", { type: "folder" }).map((row) => row.id)).toEqual(["f3", "f2"]);
    expect(searchDocuments(all, "a", { type: "document" }).map((row) => row.id)).toEqual(["d4", "d2", "d3"]);
    expect(searchDocuments(all, "a").map((row) => row.id)).toEqual(["f3", "d4", "f2", "d2", "d3"]);
    expect(searchDocuments([docs[2], docs[3]], "a").map((row) => row.id)).toEqual(["f2", "d2"]);
    expect(searchDocuments([docs[3], docs[2]], "a").map((row) => row.id)).toEqual(["f2", "d2"]);
  });
});

const entry = (id: string): FileEntry => ({ hash: "", id, size: 0 });

describe("pageIdsFromContent", () => {
  const rows = (...r: unknown[]) => ({ cPages: { pages: r } });

  it("drops deleted and malformed rows however deleted is encoded", () => {
    const ids = pageIdsFromContent(
      rows(
        null,
        "x",
        { id: 5 },
        { id: "a", deleted: null },
        { id: "b", deleted: 1 },
        { id: "c", deleted: { value: true } },
        { id: "d", deleted: { value: false } },
        { id: "e", deleted: "yes" },
        { id: "f", deleted: false },
      ),
      [],
    );
    expect(ids.map((p) => p.id)).toEqual(["a", "d", "f"]);
  });

  it("sorts by idx: numbers, strings, missing, with ties kept in order", () => {
    const idx = (value: unknown, id: string) => ({ id, idx: { value } });
    expect(pageIdsFromContent(rows(idx(2, "b"), idx(1, "a"), idx(2, "c")), []).map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(pageIdsFromContent(rows(idx(3, "a"), idx(1, "b")), []).map((p) => p.id)).toEqual(["b", "a"]);
    expect(pageIdsFromContent(rows(idx("b", "x"), idx("a", "y"), idx("b", "z")), []).map((p) => p.id)).toEqual(["y", "x", "z"]);
    expect(pageIdsFromContent(rows(idx("a", "x"), { id: "y" }), []).map((p) => p.id)).toEqual(["y", "x"]);
  });

  it("maps redir to a 1-based PDF page and null otherwise", () => {
    const ids = pageIdsFromContent(rows({ id: "a", redir: { value: 4 } }, { id: "b", redir: { value: "x" } }), []);
    expect(ids).toEqual([{ id: "a", pdfPage: 5 }, { id: "b", pdfPage: null }]);
  });

  it("maps content.pages through redirectionPageMap when it matches, else by position", () => {
    expect(pageIdsFromContent({ pages: ["a", "b", "c"], redirectionPageMap: [1, -1, 0] }, [])).toEqual([
      { id: "a", pdfPage: 2 },
      { id: "b", pdfPage: null },
      { id: "c", pdfPage: 1 },
    ]);
    const byPosition = [{ id: "a", pdfPage: 1 }, { id: "b", pdfPage: 2 }];
    expect(pageIdsFromContent({ pages: ["a", "b"] }, [])).toEqual(byPosition);
    expect(pageIdsFromContent({ pages: ["a", "b"], redirectionPageMap: [0] }, [])).toEqual(byPosition);
    expect(pageIdsFromContent({ pages: ["a", "b"], redirectionPageMap: [0, 1.5] }, [])).toEqual(byPosition);
    expect(pageIdsFromContent({ pages: ["a", "b"], redirectionPageMap: [0, "1"] }, [])).toEqual(byPosition);
  });

  it("falls back to content.pages, then to the .rm files sorted by id", () => {
    expect(pageIdsFromContent({ pages: ["a", "b"] }, [])).toEqual([
      { id: "a", pdfPage: 1 },
      { id: "b", pdfPage: 2 },
    ]);
    const files = [entry("d/b.rm"), entry("d/a.rm"), entry("d.metadata")];
    const want = [{ id: "d/a", pdfPage: null }, { id: "d/b", pdfPage: null }];
    expect(pageIdsFromContent({ pages: [1, 2] }, files)).toEqual(want);
    expect(pageIdsFromContent({ cPages: {} }, files)).toEqual(want);
    expect(pageIdsFromContent({ cPages: 3 }, files)).toEqual(want);
  });
});

async function pdfBytes(pages: number): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i++) pdf.addPage([200, 200]);
  return pdf.save();
}

const contentHash = (cloud: ReturnType<typeof fakeCloud>) =>
  cloud.docFiles(ID).find((row) => row.id === `${ID}.content`)!.hash;
const blobHash = (cloud: ReturnType<typeof fakeCloud>, name: string) =>
  cloud.docFiles(ID).find((row) => row.id === name)!.hash;

describe("resolveDocument errors", () => {
  it("is not_found without a metadata file, for deleted items and for folders", async () => {
    let cloud = seed();
    tamper(cloud, { [docHash(cloud)]: new Response("3\n") });
    await expect(readDocument(ID)).rejects.toMatchObject({ code: "not_found" });
    seed(undefined, { ...META, deleted: true });
    await expect(readDocument(ID)).rejects.toMatchObject({ code: "not_found" });
    seed(undefined, { ...META, type: "CollectionType" });
    await expect(readDocument(ID)).rejects.toMatchObject({ code: "not_found" });
    cloud = seed();
    await expect(readDocument("33333333-3333-3333-3333-333333333333")).rejects.toMatchObject({ code: "not_found" });
  });

  it("maps unparseable metadata or content to unavailable and keeps cloud errors as they are", async () => {
    seed(undefined, "not json");
    await expect(readDocument(ID)).rejects.toMatchObject({ code: "unavailable", message: "unavailable" });
    let cloud = seed();
    tamper(cloud, { [metaHash(cloud)]: new Response("", { status: 500 }) });
    await expect(readDocument(ID)).rejects.toMatchObject({ code: "unavailable", status: 500 });
    cloud = seed({ [`${ID}.content`]: "{nope" });
    await expect(readDocument(ID)).rejects.toMatchObject({ code: "unavailable", status: 0 });
    cloud = seed({ [`${ID}.content`]: "{}" });
    tamper(cloud, { [contentHash(cloud)]: new Response("", { status: 500 }) });
    await expect(readDocument(ID)).rejects.toMatchObject({ code: "unavailable", status: 500 });
  });

  it("names a document by id when its metadata has no usable name or type", async () => {
    seed({ [`${ID}.content`]: JSON.stringify({ pageCount: 1 }) }, { visibleName: 3, type: 3 });
    await expect(readDocument(ID)).resolves.toMatchObject({ id: ID, name: ID, fileType: "notebook", pageCount: 1 });
  });
});

describe("readDocument", () => {
  const P1 = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const P2 = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

  it("reads pages from .rm files when content lists none, in id order", async () => {
    seed({
      [`${ID}/${P2}.rm`]: writeRm({ paragraphs: [{ text: "two" }] }),
      [`${ID}/${P1}.rm`]: writeRm({ paragraphs: [{ text: "one" }] }),
    });
    const out = await readDocument(ID);
    expect(out.pageCount).toBe(2);
    expect(out.pages.map((p) => p.text)).toEqual(["one", "two"]);
    await expect(readDocument(ID, "3")).resolves.toMatchObject({ pages: [] });
  });

  it("takes the page count from content.pageCount, else the PDF, else zero", async () => {
    seed({ [`${ID}.content`]: JSON.stringify({ pageCount: 2 }) });
    await expect(readDocument(ID)).resolves.toMatchObject({
      pageCount: 2,
      pages: [{ page: 1, text: "" }, { page: 2, text: "" }],
    });
    seed({ [`${ID}.content`]: JSON.stringify({ pageCount: "2" }) });
    await expect(readDocument(ID)).rejects.toMatchObject({ code: "invalid_input", message: "invalid pages" });
    seed({ [`${ID}.pdf`]: await pdfBytes(3) });
    await expect(readDocument(ID)).resolves.toMatchObject({ fileType: "pdf", pageCount: 3 });
  });

  it("fails as unavailable for a source PDF that does not parse, and keeps cloud errors", async () => {
    seed({ [`${ID}.pdf`]: "not a pdf" });
    await expect(readDocument(ID)).rejects.toMatchObject({ code: "unavailable", status: 0 });
    const cloud = seed({ [`${ID}.pdf`]: await pdfBytes(1) });
    tamper(cloud, { [blobHash(cloud, `${ID}.pdf`)]: new Response("", { status: 500 }) });
    await expect(readDocument(ID)).rejects.toMatchObject({ code: "unavailable", status: 500 });
  });

  it("reports an unreadable page as unavailable and a failed page download as the cloud error", async () => {
    const content = JSON.stringify({ cPages: { pages: [{ id: P1, idx: { value: "a" } }] } });
    seed({ [`${ID}.content`]: content, [`${ID}/${P1}.rm`]: "garbage" });
    await expect(readDocument(ID)).rejects.toMatchObject({ code: "unavailable", status: 0 });
    const cloud = seed({ [`${ID}.content`]: content, [`${ID}/${P1}.rm`]: writeRm() });
    tamper(cloud, { [blobHash(cloud, `${ID}/${P1}.rm`)]: new Response("", { status: 500 }) });
    await expect(readDocument(ID)).rejects.toMatchObject({ code: "unavailable", status: 500 });
  });
});

describe("renderPage", () => {
  const content = (over: object) => ({ [`${ID}.content`]: JSON.stringify(over) });

  it("rejects pages below 1, fractional pages and pages past the end", async () => {
    seed(content({ pageCount: 1 }));
    for (const page of [0, -1, 1.5, Number.NaN, 2]) {
      await expect(renderPage(ID, page)).rejects.toMatchObject({ code: "invalid_input", message: "invalid page" });
    }
  });

  it("treats a non-numeric content.pageCount as no pages", async () => {
    seed(content({ pageCount: "1" }));
    await expect(renderPage(ID, 1)).rejects.toMatchObject({ code: "invalid_input", message: "invalid page" });
  });

  it("renders a blank page for a listed page without an .rm file", async () => {
    seed(content({ pageCount: 2 }));
    const { png, text } = await renderPage(ID, 2);
    expect(Buffer.from(png.slice(0, 4))).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(text).toBe("Doc page 2");
  });

  it("maps an oversized page to unavailable: too-large, without logging", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const P = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const stroke = { tool: 2, color: 0, points: new Array(8001).fill({ x: 0, y: 0 }) };
    seed({
      ...content({ cPages: { pages: [{ id: P, idx: { value: "a" } }] } }),
      [`${ID}/${P}.rm`]: writeLegacyRm(5, [new Array(25).fill(stroke)]),
    });
    await expect(renderPage(ID, 1)).rejects.toMatchObject({ code: "unavailable", message: "too-large" });
    expect(warn).not.toHaveBeenCalled();
  });
});
