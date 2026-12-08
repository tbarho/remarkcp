import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RemarkableError,
  exchangeUserToken,
  listDocumentFiles,
  listDocuments,
  listFolder,
  listLibrary,
  readDocument,
  registerDevice,
  renderPage,
  resetRemarkableClient,
  searchDocuments,
  type Document,
} from "@/lib/remarkable";
import { PDFDocument } from "pdf-lib";
import { pngPixels } from "./png-pixels";
import { writeLegacyRm, writeLine, writeRm } from "./rm-write";

const USER_TOKEN_URL =
  "https://webapp-prod.cloud.remarkable.engineering/token/json/2/user/new";
const ROOT_URL = "https://internal.cloud.remarkable.com/sync/v4/root";
const FILES_URL = "https://internal.cloud.remarkable.com/sync/v3/files";
const DEVICE_TOKEN = "fixture-device-token";
const USER_TOKEN = "fixture-user-token";
const ROOT_HASH = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DOC_ID = "11111111-1111-1111-1111-111111111111";
const DOC_HASH = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const FOLDER_ID = "22222222-2222-2222-2222-222222222222";
const FOLDER_HASH = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const DOC_META_HASH = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
const FOLDER_META_HASH =
  "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";

const fixtures = path.join(__dirname, "fixtures/remarkable");
const fixture = (name: string) =>
  readFileSync(path.join(fixtures, name), "utf8");

const ROOT_JSON = fixture("root.json");
const ROOT_INDEX = fixture("root.index");
const DOC_INDEX = fixture("doc.index");
const FOLDER_INDEX = fixture("folder.index");
const DOC_METADATA = fixture("doc.metadata.json");
const FOLDER_METADATA = fixture("folder.metadata.json");

beforeEach(() => {
  process.env.REMARKABLE_TOKEN = DEVICE_TOKEN;
  resetRemarkableClient();
});

afterEach(() => {
  resetRemarkableClient();
  delete process.env.REMARKABLE_TOKEN;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function json(body: string, status = 200): Response {
  return new Response(body, { status });
}

function mockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("reMarkable client", () => {
  it("exchanges the device token for a user token and caches it", async () => {
    const fetchMock = mockFetch((url, init) => {
      expect(url).toBe(USER_TOKEN_URL);
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        `Bearer ${DEVICE_TOKEN}`,
      );
      return json(USER_TOKEN);
    });

    await expect(exchangeUserToken()).resolves.toBe(USER_TOKEN);
    await expect(exchangeUserToken()).resolves.toBe(USER_TOKEN);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("parses a root hash and index into a document list", async () => {
    const fetchMock = mockFetch((url, init) => {
      if (url === USER_TOKEN_URL) return json(USER_TOKEN);
      expect((init?.method ?? "GET").toUpperCase()).toBe("GET");
      const filename = new Headers(init?.headers).get("rm-filename");
      if (filename === "index") return json("", 400);
      if (url === ROOT_URL) return json(ROOT_JSON);
      if (url === `${FILES_URL}/${ROOT_HASH}`) return json(ROOT_INDEX);
      if (url === `${FILES_URL}/${DOC_HASH}`) {
        if (filename === `${DOC_ID}.docSchema`) return json(DOC_INDEX);
        return json("", 400);
      }
      if (url === `${FILES_URL}/${FOLDER_HASH}`) {
        if (filename === `${FOLDER_ID}.docSchema`) return json(FOLDER_INDEX);
        return json("", 400);
      }
      if (url === `${FILES_URL}/${DOC_META_HASH}`) return json(DOC_METADATA);
      if (url === `${FILES_URL}/${FOLDER_META_HASH}`) return json(FOLDER_METADATA);
      throw new Error(`unexpected url ${url}`);
    });

    await expect(listDocuments()).resolves.toEqual([
      {
        id: DOC_ID,
        hash: DOC_HASH,
        name: "Weekly notes",
        type: "DocumentType",
        parent: "",
        lastModified: "2023-11-14T22:13:20.000Z",
        fileType: "pdf",
        files: expect.any(Array),
      },
      {
        id: FOLDER_ID,
        hash: FOLDER_HASH,
        name: "Projects",
        type: "CollectionType",
        parent: "",
        lastModified: "2023-11-14T22:13:21.000Z",
        fileType: "",
        files: expect.any(Array),
      },
    ]);

    await expect(listDocumentFiles(DOC_HASH, DOC_ID)).resolves.toEqual([
      {
        hash: DOC_META_HASH,
        id: "11111111-1111-1111-1111-111111111111.metadata",
        size: 180,
      },
      {
        hash: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        id: "11111111-1111-1111-1111-111111111111.pdf",
        size: 999,
      },
    ]);

    for (const [url, init] of fetchMock.mock.calls) {
      const method = ((init?.method ?? "GET") as string).toUpperCase();
      if (String(url).startsWith("https://internal.cloud.remarkable.com")) {
        expect(method).toBe("GET");
      }
    }
  });

  it("listLibrary reports incomplete when an entry cannot be read, but not when it is deleted", async () => {
    const cases: Array<[string, (url: string) => Response | undefined, number, boolean]> = [
      ["all readable", () => undefined, 2, true],
      ["folder deleted", (url) => (url === `${FILES_URL}/${FOLDER_META_HASH}` ? json(JSON.stringify({ deleted: true })) : undefined), 1, true],
      ["folder docSchema 404", (url) => (url === `${FILES_URL}/${FOLDER_HASH}` ? json("", 404) : undefined), 1, false],
      ["folder metadata 404", (url) => (url === `${FILES_URL}/${FOLDER_META_HASH}` ? json("", 404) : undefined), 1, false],
      ["folder metadata garbled", (url) => (url === `${FILES_URL}/${FOLDER_META_HASH}` ? json("{oops") : undefined), 1, false],
    ];
    for (const [name, override, count, complete] of cases) {
      resetRemarkableClient();
      mockFetch((url, init) => {
        if (url === USER_TOKEN_URL) return json(USER_TOKEN);
        const special = override(url);
        if (special) return special;
        if (url === ROOT_URL) return json(ROOT_JSON);
        if (url === `${FILES_URL}/${ROOT_HASH}`) return json(ROOT_INDEX);
        const filename = new Headers(init?.headers).get("rm-filename");
        if (url === `${FILES_URL}/${DOC_HASH}` && filename === `${DOC_ID}.docSchema`) return json(DOC_INDEX);
        if (url === `${FILES_URL}/${FOLDER_HASH}` && filename === `${FOLDER_ID}.docSchema`) return json(FOLDER_INDEX);
        if (url === `${FILES_URL}/${DOC_META_HASH}`) return json(DOC_METADATA);
        if (url === `${FILES_URL}/${FOLDER_META_HASH}`) return json(FOLDER_METADATA);
        throw new Error(`unexpected url ${url}`);
      });
      const library = await listLibrary();
      expect(library.documents.map((doc) => doc.id), name).toEqual(
        count === 2 ? [DOC_ID, FOLDER_ID] : [DOC_ID],
      );
      expect(library.complete, name).toBe(complete);
    }
  });

  it("maps a 401 from reMarkable to a clean unauthorized error", async () => {
    mockFetch(() =>
      new Response("raw-forbidden-body", {
        status: 401,
        headers: { "www-authenticate": "Bearer realm=cloud" },
      }),
    );

    const err = await exchangeUserToken().catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(RemarkableError);
    expect(err).toMatchObject({ code: "unauthorized", message: "unauthorized" });
    expect(String(err)).not.toContain("raw-forbidden-body");
    expect(String(err)).not.toContain("www-authenticate");
    expect(String(err)).not.toContain(DEVICE_TOKEN);
    expect(JSON.stringify(err)).not.toContain("raw-forbidden-body");
  });

  it("makes no non-GET request to storage", async () => {
    const fetchMock = mockFetch((url) => {
      if (url === USER_TOKEN_URL) return json(USER_TOKEN);
      if (url === ROOT_URL) return json(ROOT_JSON);
      if (url === `${FILES_URL}/${ROOT_HASH}`) return json(ROOT_INDEX);
      if (url === `${FILES_URL}/${DOC_HASH}`) return json(DOC_INDEX);
      if (url === `${FILES_URL}/${FOLDER_HASH}`) return json(FOLDER_INDEX);
      if (url === `${FILES_URL}/${DOC_META_HASH}`) return json(DOC_METADATA);
      if (url === `${FILES_URL}/${FOLDER_META_HASH}`) return json(FOLDER_METADATA);
      throw new Error(`unexpected url ${url}`);
    });

    await listDocuments();

    const storageCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).startsWith("https://internal.cloud.remarkable.com"),
    );
    expect(storageCalls.length).toBeGreaterThan(0);
    for (const [, init] of storageCalls) {
      expect((init?.method ?? "GET").toUpperCase()).toBe("GET");
    }
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url).startsWith("https://internal.cloud.remarkable.com") &&
          ["PUT", "POST", "PATCH", "DELETE"].includes(
            (init?.method ?? "GET").toUpperCase(),
          ),
      ),
    ).toBe(false);
  });

  it("refreshes the user token and retries storage GET on 401", async () => {
    let tokens = 0;
    let roots = 0;
    mockFetch((url, init) => {
      if (url === USER_TOKEN_URL) {
        tokens += 1;
        return json(tokens === 1 ? "user-token-a" : "user-token-b");
      }
      const auth = new Headers(init?.headers).get("authorization");
      if (url === ROOT_URL) {
        roots += 1;
        if (roots === 1) {
          expect(auth).toBe("Bearer user-token-a");
          return json("expired", 401);
        }
        expect(auth).toBe("Bearer user-token-b");
        return json(ROOT_JSON);
      }
      expect(auth).toBe("Bearer user-token-b");
      if (url === `${FILES_URL}/${ROOT_HASH}`) return json(ROOT_INDEX);
      if (url === `${FILES_URL}/${DOC_HASH}`) return json(DOC_INDEX);
      if (url === `${FILES_URL}/${FOLDER_HASH}`) return json(FOLDER_INDEX);
      if (url === `${FILES_URL}/${DOC_META_HASH}`) return json(DOC_METADATA);
      if (url === `${FILES_URL}/${FOLDER_META_HASH}`) return json(FOLDER_METADATA);
      throw new Error(`unexpected url ${url}`);
    });

    await listDocuments();
    expect(tokens).toBe(2);
    expect(roots).toBe(2);
  });

  it("maps 429 and 5xx to unavailable", async () => {
    mockFetch(() => json("slow", 429));
    await expect(exchangeUserToken()).rejects.toMatchObject({
      code: "unavailable",
      status: 429,
    });

    resetRemarkableClient();
    mockFetch(() => json("down", 503));
    await expect(exchangeUserToken()).rejects.toMatchObject({
      code: "unavailable",
      status: 503,
    });
  });

  it("dedupes an in-flight token exchange", async () => {
    let release: (value: Response) => void = () => {};
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetchMock = mockFetch(() => gate);

    const first = exchangeUserToken();
    const second = exchangeUserToken();
    release(json(USER_TOKEN));
    await expect(Promise.all([first, second])).resolves.toEqual([
      USER_TOKEN,
      USER_TOKEN,
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("registers a device with mocked fetch", async () => {
    const fetchMock = mockFetch((url, init) => {
      expect(url).toBe(
        "https://webapp-prod.cloud.remarkable.engineering/token/json/2/device/new",
      );
      expect(init?.method).toBe("POST");
      const body = JSON.parse(String(init?.body)) as {
        code: string;
        deviceDesc: string;
        deviceID: string;
      };
      expect(body.code).toBe("fixture-one-time-code");
      expect(body.deviceDesc).toBe("desktop-linux");
      expect(body.deviceID).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      return json(DEVICE_TOKEN);
    });

    await expect(registerDevice("fixture-one-time-code")).resolves.toBe(
      DEVICE_TOKEN,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects an unsupported index schema", async () => {
    mockFetch((url) => {
      if (url === USER_TOKEN_URL) return json(USER_TOKEN);
      if (url === ROOT_URL) return json(ROOT_JSON);
      if (url === `${FILES_URL}/${ROOT_HASH}`) {
        return json(
          "2\nbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:0:11111111-1111-1111-1111-111111111111:0:1\n",
        );
      }
      throw new Error(`unexpected url ${url}`);
    });

    await expect(listDocuments()).rejects.toMatchObject({ code: "unavailable" });
  });

  it("propagates a 5xx mid-list instead of a partial result", async () => {
    mockFetch((url) => {
      if (url === USER_TOKEN_URL) return json(USER_TOKEN);
      if (url === ROOT_URL) return json(ROOT_JSON);
      if (url === `${FILES_URL}/${ROOT_HASH}`) return json(ROOT_INDEX);
      if (url === `${FILES_URL}/${DOC_HASH}`) return json(DOC_INDEX);
      if (url === `${FILES_URL}/${DOC_META_HASH}`) return json(DOC_METADATA);
      if (url === `${FILES_URL}/${FOLDER_HASH}`) return json("down", 503);
      throw new Error(`unexpected url ${url}`);
    });

    await expect(listDocuments()).rejects.toMatchObject({
      code: "unavailable",
      status: 503,
    });
  });

  it("lists root children with paths, folders first", async () => {
    mockFetch((url) => {
      if (url === USER_TOKEN_URL) return json(USER_TOKEN);
      if (url === ROOT_URL) return json(ROOT_JSON);
      if (url === `${FILES_URL}/${ROOT_HASH}`) return json(ROOT_INDEX);
      if (url === `${FILES_URL}/${DOC_HASH}`) return json(DOC_INDEX);
      if (url === `${FILES_URL}/${FOLDER_HASH}`) return json(FOLDER_INDEX);
      if (url === `${FILES_URL}/${DOC_META_HASH}`) return json(DOC_METADATA);
      if (url === `${FILES_URL}/${FOLDER_META_HASH}`) return json(FOLDER_METADATA);
      throw new Error(`unexpected url ${url}`);
    });

    expect(listFolder(await listDocuments())).toEqual([
      {
        id: "22222222-2222-2222-2222-222222222222",
        name: "Projects",
        type: "folder",
        fileType: "",
        path: "/Projects",
        lastModified: "2023-11-14T22:13:21.000Z",
      },
      {
        id: "11111111-1111-1111-1111-111111111111",
        name: "Weekly notes",
        type: "document",
        fileType: "pdf",
        path: "/Weekly notes",
        lastModified: "2023-11-14T22:13:20.000Z",
      },
    ]);
  });
});

function item(partial: Partial<Document> & Pick<Document, "id" | "name">): Document {
  return {
    type: "DocumentType",
    parent: "",
    lastModified: null,
    fileType: "notebook",
    hash: "",
    files: [],
    ...partial,
  };
}

describe("listFolder and searchDocuments", () => {
  const work = item({
    id: "work",
    name: "Work",
    type: "CollectionType",
    fileType: "",
  });
  const meetings = item({
    id: "meet",
    name: "Meetings",
    type: "CollectionType",
    parent: "work",
    fileType: "",
  });
  const standup = item({
    id: "standup",
    name: "Standup notes",
    parent: "meet",
  });
  const dumped = item({
    id: "dumped",
    name: "Old notes",
    parent: "trash",
  });
  const nested = [work, meetings, standup, dumped];

  it("lists a nested folder by path and by id", () => {
    const byPath = listFolder(nested, "/Work/Meetings");
    const byId = listFolder(nested, "meet");
    expect(byPath).toEqual(byId);
    expect(byPath).toEqual([
      {
        id: "standup",
        name: "Standup notes",
        type: "document",
        fileType: "notebook",
        path: "/Work/Meetings/Standup notes",
        lastModified: null,
      },
    ]);
  });

  it("excludes trash unless includeTrash is true", () => {
    expect(listFolder(nested).map((entry) => entry.id)).toEqual(["work"]);
    expect(listFolder(nested, "trash")).toEqual([]);
    expect(listFolder(nested, "trash", true)).toEqual([
      {
        id: "dumped",
        name: "Old notes",
        type: "document",
        fileType: "notebook",
        path: "/trash/Old notes",
        lastModified: null,
      },
    ]);
  });

  it("resolves a returned /trash/ path", () => {
    const old = item({
      id: "old",
      name: "Old",
      type: "CollectionType",
      parent: "trash",
      fileType: "",
    });
    const child = item({ id: "child", name: "Kept", parent: "old" });
    const docs = [old, child];
    const [listed] = listFolder(docs, "trash", true);
    expect(listed.path).toBe("/trash/Old");
    expect(listFolder(docs, listed.path, true)).toEqual([
      {
        id: "child",
        name: "Kept",
        type: "document",
        fileType: "notebook",
        path: "/trash/Old/Kept",
        lastModified: null,
      },
    ]);
  });

  it("prefers an exact folder name and throws ambiguous on collisions", () => {
    const work = item({
      id: "exact",
      name: "Work",
      type: "CollectionType",
      fileType: "",
    });
    const folded = item({
      id: "folded",
      name: "work",
      type: "CollectionType",
      fileType: "",
    });
    const child = item({ id: "child", name: "Doc", parent: "exact" });
    expect(listFolder([work, folded, child], "/Work").map((entry) => entry.id)).toEqual([
      "child",
    ]);

    const dupA = item({
      id: "dup-a",
      name: "Meetings",
      type: "CollectionType",
      parent: "exact",
      fileType: "",
    });
    const dupB = item({
      id: "dup-b",
      name: "Meetings",
      type: "CollectionType",
      parent: "exact",
      fileType: "",
    });
    const collide = [work, dupA, dupB];
    expect(() => listFolder(collide, "/Work/Meetings")).toThrow(RemarkableError);
    expect(() => listFolder(collide, "/Work/Meetings")).toThrow("ambiguous");
    expect(() => listFolder(collide, "/Work/Meetings")).toThrow("dup-a");
    expect(() => listFolder(collide, "/Work/Meetings")).toThrow("dup-b");

    const upper = item({
      id: "upper",
      name: "WORK",
      type: "CollectionType",
      fileType: "",
    });
    expect(() => listFolder([work, upper], "/work")).toThrow("upper");
  });

  it("stops path walks on a parent cycle", () => {
    const a = item({
      id: "a",
      name: "A",
      type: "CollectionType",
      parent: "b",
      fileType: "",
    });
    const b = item({
      id: "b",
      name: "B",
      type: "CollectionType",
      parent: "a",
      fileType: "",
    });
    expect(listFolder([a, b], "a")).toEqual([
      {
        id: "b",
        name: "B",
        type: "folder",
        fileType: "",
        path: "/A/B",
        lastModified: null,
      },
    ]);
  });

  it("searches names case-insensitively and respects limit", () => {
    const docs = [
      item({ id: "1", name: "Weekly notes" }),
      item({ id: "2", name: "Other" }),
      item({ id: "3", name: "NOTEBOOK ideas" }),
      item({ id: "4", name: "Meeting notes" }),
      item({ id: "5", name: "note" }),
      dumped,
    ];
    expect(searchDocuments(docs, "note").map((entry) => entry.id)).toEqual([
      "5",
      "3",
      "4",
      "1",
    ]);
    expect(searchDocuments(docs, "note", { limit: 2 }).map((entry) => entry.id)).toEqual(
      ["5", "3"],
    );
  });

  it("throws not_found for an unknown folder", () => {
    expect(() => listFolder(nested, "/Work/Missing")).toThrow(RemarkableError);
    expect(() => listFolder(nested, "/Work/Missing")).toThrow("not_found");
  });
});

function hex(n: number): string {
  return n.toString(16).padStart(64, "0");
}

function indexLines(
  entries: { hash: string; id: string; size?: number }[],
): string {
  return `3\n${entries.map((e) => `${e.hash}:0:${e.id}:0:${e.size ?? 1}`).join("\n")}\n`;
}

function metaJson(name: string): string {
  return JSON.stringify({
    visibleName: name,
    type: "DocumentType",
    parent: "",
    lastModified: "1700000000000",
    deleted: false,
  });
}

function pdfWithPages(texts: string[]): Uint8Array {
  const n = texts.length;
  const fontId = 3 + n * 2;
  const kids = texts.map((_, i) => `${3 + i * 2} 0 R`).join(" ");
  const objs: string[] = [];
  objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[2] = `<< /Type /Pages /Kids [${kids}] /Count ${n} >>`;
  texts.forEach((text, i) => {
    const pageId = 3 + i * 2;
    const contentId = pageId + 1;
    const escaped = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
    objs[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`;
    objs[contentId] =
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
  });
  objs[fontId] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  let body = "%PDF-1.1\n";
  const offsets = [0];
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = Buffer.byteLength(body);
    body += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefAt = Buffer.byteLength(body);
  let xref = `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objs.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += xref;
  body += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(body);
}

const NB_ID = "33333333-3333-3333-3333-333333333333";
const PDF_ID = "44444444-4444-4444-4444-444444444444";
const EPUB_ID = "55555555-5555-5555-5555-555555555555";
const NB_P1 = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1";
const NB_P2 = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2";
const PDF_P1 = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1";
const EPUB_P1 = "cccccccc-cccc-cccc-cccc-ccccccccccc1";
const READ_ROOT = hex(0xa0);
const NB_HASH = hex(0xb1);
const PDF_HASH = hex(0xb2);
const EPUB_HASH = hex(0xb3);
const blobs: Record<string, string | Uint8Array> = {
  [READ_ROOT]: indexLines([
    { hash: NB_HASH, id: NB_ID },
    { hash: PDF_HASH, id: PDF_ID },
    { hash: EPUB_HASH, id: EPUB_ID },
  ]),
  [NB_HASH]: indexLines([
    { hash: hex(0xc1), id: `${NB_ID}.metadata` },
    { hash: hex(0xc2), id: `${NB_ID}.content` },
    { hash: hex(0xc3), id: `${NB_P1}.rm` },
    { hash: hex(0xc4), id: `${NB_P2}.rm` },
  ]),
  [PDF_HASH]: indexLines([
    { hash: hex(0xd1), id: `${PDF_ID}.metadata` },
    { hash: hex(0xd2), id: `${PDF_ID}.content` },
    { hash: hex(0xd3), id: `${PDF_ID}.pdf` },
    { hash: hex(0xd4), id: `${PDF_P1}.rm` },
  ]),
  [EPUB_HASH]: indexLines([
    { hash: hex(0xe1), id: `${EPUB_ID}.metadata` },
    { hash: hex(0xe2), id: `${EPUB_ID}.content` },
    { hash: hex(0xe3), id: `${EPUB_ID}.epub` },
    { hash: hex(0xe4), id: `${EPUB_P1}.rm` },
  ]),
  [hex(0xc1)]: metaJson("Notebook"),
  [hex(0xc2)]: JSON.stringify({
    fileType: "notebook",
    pageCount: 2,
    cPages: {
      pages: [
        { id: NB_P1, idx: { value: "ba" } },
        { id: NB_P2, idx: { value: "bb" } },
      ],
    },
  }),
  [hex(0xc3)]: writeRm({
    paragraphs: [
      { text: "Heading", style: 2 },
      { text: "Bullet", style: 4 },
    ],
  }),
  [hex(0xc4)]: writeRm({ paragraphs: [{ text: "Page two" }] }),
  [hex(0xd1)]: metaJson("Paper"),
  [hex(0xd2)]: JSON.stringify({
    fileType: "pdf",
    pageCount: 2,
    pages: [PDF_P1, "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2"],
  }),
  [hex(0xd3)]: pdfWithPages(["PDF one", "PDF two"]),
  [hex(0xd4)]: writeRm({ highlights: [{ text: "glow", color: 4 }] }),
  [hex(0xe1)]: metaJson("Book"),
  [hex(0xe2)]: JSON.stringify({
    fileType: "epub",
    pageCount: 1,
    pages: [EPUB_P1],
  }),
  [hex(0xe3)]: "epub-bytes",
  [hex(0xe4)]: writeRm({ highlights: [{ text: "epub hi", color: 3 }] }),
};

function mockReadLibrary() {
  return mockFetch((url, init) => {
    if (new Headers(init?.headers).get("rm-filename") === "index") {
      return json("", 400);
    }
    if (url === USER_TOKEN_URL) return json(USER_TOKEN);
    if (url === ROOT_URL) return json(JSON.stringify({ hash: READ_ROOT }));
    const hash = url.slice(`${FILES_URL}/`.length);
    const body = blobs[hash];
    if (body == null) throw new Error(`unexpected url ${url}`);
    return new Response(typeof body === "string" ? body : Buffer.from(body));
  });
}

describe("readDocument", () => {
  it("reads notebook typed text and a page range", async () => {
    const fetchMock = mockReadLibrary();
    await expect(readDocument(NB_ID, "1-2")).resolves.toEqual({
      id: NB_ID,
      name: "Notebook",
      fileType: "notebook",
      pageCount: 2,
      pages: [
        {
          page: 1,
          text: "# Heading\n- Bullet",
          highlights: [],
        },
        {
          page: 2,
          text: "Page two",
          highlights: [],
        },
      ],
    });
    await expect(readDocument(NB_ID, "2")).resolves.toMatchObject({
      pages: [{ page: 2, text: "Page two" }],
    });
    const storage = fetchMock.mock.calls.filter(([url]) =>
      String(url).startsWith("https://internal.cloud.remarkable.com"),
    );
    expect(storage.length).toBeGreaterThan(0);
    for (const [, init] of storage) {
      expect((init?.method ?? "GET").toUpperCase()).toBe("GET");
    }
    const fetched = new Set(storage.map(([url]) => String(url)));
    expect(fetched.has(`${FILES_URL}/${PDF_HASH}`)).toBe(false);
    expect(fetched.has(`${FILES_URL}/${EPUB_HASH}`)).toBe(false);
  });

  it("reads PDF text and .rm highlights", async () => {
    mockReadLibrary();
    await expect(readDocument(PDF_ID, "1")).resolves.toEqual({
      id: PDF_ID,
      name: "Paper",
      fileType: "pdf",
      pageCount: 2,
      pages: [
        {
          page: 1,
          text: "PDF one",
          highlights: [{ text: "glow", color: "green", page: 1 }],
        },
      ],
    });
  });

  it("returns EPUB highlights without text extraction", async () => {
    mockReadLibrary();
    await expect(readDocument(EPUB_ID)).resolves.toEqual({
      id: EPUB_ID,
      name: "Book",
      fileType: "epub",
      pageCount: 1,
      message: "EPUB text extraction is unsupported",
      pages: [
        {
          page: 1,
          text: "",
          highlights: [{ text: "epub hi", color: "yellow", page: 1 }],
        },
      ],
    });
  });

  it("returns not_found for an unknown id", async () => {
    mockReadLibrary();
    await expect(readDocument("missing")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("caps a wide page range at 20", async () => {
    const id = "66666666-6666-6666-6666-666666666666";
    const docHash = hex(0xf1);
    const pages = Array.from({ length: 21 }, (_, i) => ({
      id: `page-${i + 1}`,
      idx: { value: `b${String(i).padStart(2, "0")}` },
    }));
    const rmFiles = pages.map((page, i) => ({
      hash: hex(0xf10 + i),
      id: `${page.id}.rm`,
    }));
    mockFetch((url) => {
      if (url === USER_TOKEN_URL) return json(USER_TOKEN);
      if (url === ROOT_URL) return json(JSON.stringify({ hash: hex(0xf0) }));
      if (url === `${FILES_URL}/${hex(0xf0)}`) {
        return json(indexLines([{ hash: docHash, id }]));
      }
      if (url === `${FILES_URL}/${docHash}`) {
        return json(
          indexLines([
            { hash: hex(0xf2), id: `${id}.metadata` },
            { hash: hex(0xf3), id: `${id}.content` },
            ...rmFiles,
          ]),
        );
      }
      if (url === `${FILES_URL}/${hex(0xf2)}`) return json(metaJson("Long"));
      if (url === `${FILES_URL}/${hex(0xf3)}`) {
        return json(JSON.stringify({ fileType: "notebook", pageCount: 21, cPages: { pages } }));
      }
      const hash = url.slice(`${FILES_URL}/`.length);
      const rm = rmFiles.find((file) => file.hash === hash);
      if (rm) {
        const n = rmFiles.indexOf(rm) + 1;
        return new Response(
          Buffer.from(writeRm({ paragraphs: [{ text: `P${n}` }] })),
        );
      }
      throw new Error(`unexpected url ${url}`);
    });
    const first = await readDocument(id, "1-100");
    expect(first.pageCount).toBe(21);
    expect(first.truncated).toBe(true);
    expect(first.nextPage).toBe(21);
    expect(first.pages.map((p) => p.page)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    const last = await readDocument(id, "21");
    expect(last.truncated).toBeUndefined();
    expect(last.pages).toEqual([
      { page: 21, text: "P21", highlights: [] },
    ]);
  });

  it("rejects a reversed page range as invalid_input", async () => {
    mockReadLibrary();
    await expect(readDocument(NB_ID, "3-1")).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("maps notebook pages through cPages redir and skips deleted entries", async () => {
    const id = "77777777-7777-7777-7777-777777777777";
    const docHash = hex(0xe10);
    const pEarly = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeee02";
    const pDel = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeee05";
    const pLate = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeee10";
    mockFetch((url) => {
      if (url === USER_TOKEN_URL) return json(USER_TOKEN);
      if (url === ROOT_URL) return json(JSON.stringify({ hash: hex(0xe00) }));
      if (url === `${FILES_URL}/${hex(0xe00)}`) {
        return json(indexLines([{ hash: docHash, id }]));
      }
      if (url === `${FILES_URL}/${docHash}`) {
        return json(
          indexLines([
            { hash: hex(0xe11), id: `${id}.metadata` },
            { hash: hex(0xe12), id: `${id}.content` },
            { hash: hex(0xe13), id: `${id}.pdf` },
            { hash: hex(0xe14), id: `${pEarly}.rm` },
            { hash: hex(0xe15), id: `${pLate}.rm` },
          ]),
        );
      }
      if (url === `${FILES_URL}/${hex(0xe11)}`) return json(metaJson("Mapped"));
      if (url === `${FILES_URL}/${hex(0xe12)}`) {
        return json(
          JSON.stringify({
            fileType: "pdf",
            pageCount: 3,
            cPages: {
              pages: [
                { id: pLate, idx: { value: 10 }, redir: { value: 0 } },
                {
                  id: pDel,
                  idx: { value: 5 },
                  deleted: { timestamp: "1:1", value: true },
                },
                { id: pEarly, idx: { value: 2 }, redir: { value: 1 } },
              ],
            },
          }),
        );
      }
      if (url === `${FILES_URL}/${hex(0xe13)}`) {
        return new Response(Buffer.from(pdfWithPages(["PDF one", "PDF two"])));
      }
      if (url === `${FILES_URL}/${hex(0xe14)}`) {
        return new Response(Buffer.from(writeRm({ paragraphs: [{ text: "early" }] })));
      }
      if (url === `${FILES_URL}/${hex(0xe15)}`) {
        return new Response(Buffer.from(writeRm({ paragraphs: [{ text: "late" }] })));
      }
      throw new Error(`unexpected url ${url}`);
    });
    await expect(readDocument(id)).resolves.toEqual({
      id,
      name: "Mapped",
      fileType: "pdf",
      pageCount: 2,
      pages: [
        {
          page: 1,
          text: "PDF two\nearly",
          highlights: [],
        },
        {
          page: 2,
          text: "PDF one\nlate",
          highlights: [],
        },
      ],
    });
  });

  // one document with a .content and a single oversize-capable file of the given name
  function mockBigFile(
    id: string,
    name: string,
    size: number,
    fileType: string,
    body: () => Response,
    pages: string[] = [],
  ) {
    const docHash = hex(0x990);
    const bigHash = hex(0x993);
    mockFetch((url) => {
      if (url === USER_TOKEN_URL) return json(USER_TOKEN);
      if (url === ROOT_URL) return json(JSON.stringify({ hash: hex(0x980) }));
      if (url === `${FILES_URL}/${hex(0x980)}`) {
        return json(indexLines([{ hash: docHash, id }]));
      }
      if (url === `${FILES_URL}/${docHash}`) {
        return json(
          indexLines([
            { hash: hex(0x991), id: `${id}.metadata` },
            { hash: hex(0x992), id: `${id}.content` },
            { hash: bigHash, id: `${id}${name}`, size },
          ]),
        );
      }
      if (url === `${FILES_URL}/${hex(0x991)}`) return json(metaJson("Huge"));
      if (url === `${FILES_URL}/${hex(0x992)}`) {
        return json(JSON.stringify({ fileType, pageCount: 1, pages }));
      }
      if (url === `${FILES_URL}/${bigHash}`) return body();
      throw new Error(`unexpected url ${url}`);
    });
  }

  const MIB = 1024 * 1024;
  const neverDownloaded = () => {
    throw new Error("downloaded oversized blob");
  };

  it("rejects a source PDF over 200MB without downloading it, saying why", async () => {
    const id = "88888888-8888-8888-8888-888888888888";
    mockBigFile(id, ".pdf", 200 * MIB + 1, "pdf", neverDownloaded);
    await expect(readDocument(id)).rejects.toMatchObject({
      code: "unavailable",
      message: "file too large",
    });
  });

  it("opens a source PDF between 50MB and 200MB", async () => {
    const id = "88888888-8888-8888-8888-888888888889";
    const doc = await PDFDocument.create();
    doc.addPage();
    const bytes = await doc.save();
    mockBigFile(id, ".pdf", 55_193_124, "pdf", () => new Response(Buffer.from(bytes)));
    await expect(readDocument(id)).resolves.toMatchObject({ name: "Huge", fileType: "pdf" });
    mockBigFile(id, ".pdf", 200 * MIB, "pdf", () => new Response(Buffer.from(bytes)));
    await expect(readDocument(id)).resolves.toMatchObject({ name: "Huge", fileType: "pdf" });
  });

  it("reports a body that drops mid-download as unavailable", async () => {
    const id = "88888888-8888-8888-8888-88888888888b";
    mockBigFile(id, ".pdf", 100, "pdf", () => {
      const res = new Response("x");
      vi.spyOn(res, "arrayBuffer").mockRejectedValue(new TypeError("terminated"));
      return res;
    });
    await expect(readDocument(id)).rejects.toMatchObject({ code: "unavailable" });
  });

  it("keeps the 50MB cap on page files", async () => {
    const id = "88888888-8888-8888-8888-88888888888a";
    const pageId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const ok = writeLegacyRm(5, [[]]);
    mockBigFile(id, `/${pageId}.rm`, 50 * MIB, "notebook", () => new Response(Buffer.from(ok)), [pageId]);
    await expect(renderPage(id, 1)).resolves.toBeDefined();
    mockBigFile(id, `/${pageId}.rm`, 50 * MIB + 1, "notebook", neverDownloaded, [pageId]);
    await expect(renderPage(id, 1)).rejects.toMatchObject({
      code: "unavailable",
      message: "file too large",
    });
  });
});

describe("nested .rm paths", () => {
  it("reads and renders documentUuid/pageUuid.rm from a schema 3 index", async () => {
    const id = "99999999-9999-9999-9999-999999999999";
    const pageId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1";
    const emptyId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2";
    const otherId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3";
    const docHash = hex(0x310);
    const rm = writeRm({
      paragraphs: [{ text: "Nested ink" }],
      extra: [
        writeLine({
          tool: 2,
          color: 0,
          points: [
            { x: 0, y: 100, width: 8 },
            { x: 50, y: 150, width: 8 },
          ],
        }),
      ],
    });
    mockFetch((url) => {
      if (url === USER_TOKEN_URL) return json(USER_TOKEN);
      if (url === ROOT_URL) return json(JSON.stringify({ hash: hex(0x300) }));
      if (url === `${FILES_URL}/${hex(0x300)}`) {
        return json(indexLines([{ hash: docHash, id }]));
      }
      if (url === `${FILES_URL}/${docHash}`) {
        return json(
          indexLines([
            { hash: hex(0x311), id: `${id}.metadata` },
            { hash: hex(0x312), id: `${id}.content` },
            { hash: hex(0x313), id: `${id}/${pageId}.rm` },
            { hash: hex(0x314), id: `${id}/${otherId}.rm` },
          ]),
        );
      }
      if (url === `${FILES_URL}/${hex(0x311)}`) return json(metaJson("Nested"));
      if (url === `${FILES_URL}/${hex(0x312)}`) {
        return json(
          JSON.stringify({
            fileType: "notebook",
            pageCount: 2,
            cPages: {
              pages: [
                { id: pageId, idx: { value: "ba" } },
                { id: emptyId, idx: { value: "bb" } },
              ],
            },
          }),
        );
      }
      if (url === `${FILES_URL}/${hex(0x313)}`) {
        return new Response(Buffer.from(rm));
      }
      if (url === `${FILES_URL}/${hex(0x314)}`) {
        return new Response(
          Buffer.from(writeRm({ paragraphs: [{ text: "wrong page" }] })),
        );
      }
      throw new Error(`unexpected url ${url}`);
    });
    await expect(readDocument(id)).resolves.toEqual({
      id,
      name: "Nested",
      fileType: "notebook",
      pageCount: 2,
      pages: [
        { page: 1, text: "Nested ink", highlights: [] },
        { page: 2, text: "", highlights: [] },
      ],
    });
    const inked = await renderPage(id, 1);
    const blank = await renderPage(id, 2);
    expect(inked.png).not.toEqual(blank.png);
  }, 20000);

  it("reads and renders a firmware 2 notebook with .lines v5 pages", async () => {
    const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaab5";
    const pageId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb5";
    const docHash = hex(0x330);
    const rm = writeLegacyRm(5, [
      [{ tool: 2, color: 0, points: [{ x: 1200, y: 1600 }, { x: 1300, y: 1700 }] }],
    ]);
    mockFetch((url) => {
      if (url === USER_TOKEN_URL) return json(USER_TOKEN);
      if (url === ROOT_URL) return json(JSON.stringify({ hash: hex(0x302) }));
      if (url === `${FILES_URL}/${hex(0x302)}`) {
        return json(indexLines([{ hash: docHash, id }]));
      }
      if (url === `${FILES_URL}/${docHash}`) {
        return json(
          indexLines([
            { hash: hex(0x331), id: `${id}.metadata` },
            { hash: hex(0x332), id: `${id}.content` },
            { hash: hex(0x333), id: `${id}/${pageId}.rm` },
          ]),
        );
      }
      if (url === `${FILES_URL}/${hex(0x331)}`) return json(metaJson("Old"));
      if (url === `${FILES_URL}/${hex(0x332)}`) {
        return json(JSON.stringify({ fileType: "notebook", pageCount: 1, pages: [pageId] }));
      }
      if (url === `${FILES_URL}/${hex(0x333)}`) return new Response(Buffer.from(rm));
      throw new Error(`unexpected url ${url}`);
    });
    await expect(readDocument(id)).resolves.toEqual({
      id,
      name: "Old",
      fileType: "notebook",
      pageCount: 1,
      pages: [{ page: 1, text: "", highlights: [] }],
    });
    const { png, text } = await renderPage(id, 1);
    expect(text).toBe("Old page 1");
    // device (1200..1300, 1600..1700) scales by 1200/1872 to about (769..833, 1026..1090)
    const img = pngPixels(png);
    expect(img.dark(760, 1020, 840, 1100)).toBeGreaterThan(50);
    expect(img.dark(0, 0, 900, 1000)).toBe(0);
    expect(img.dark(0, 0, 750, 1200)).toBe(0);
  }, 20000);

  it("prefers a bare pageUuid.rm over a nested path", async () => {
    const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa9";
    const pageId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb9";
    const docHash = hex(0x320);
    mockFetch((url) => {
      if (url === USER_TOKEN_URL) return json(USER_TOKEN);
      if (url === ROOT_URL) return json(JSON.stringify({ hash: hex(0x301) }));
      if (url === `${FILES_URL}/${hex(0x301)}`) {
        return json(indexLines([{ hash: docHash, id }]));
      }
      if (url === `${FILES_URL}/${docHash}`) {
        return json(
          indexLines([
            { hash: hex(0x321), id: `${id}.metadata` },
            { hash: hex(0x322), id: `${id}.content` },
            { hash: hex(0x323), id: `${id}/${pageId}.rm` },
            { hash: hex(0x324), id: `${pageId}.rm` },
          ]),
        );
      }
      if (url === `${FILES_URL}/${hex(0x321)}`) return json(metaJson("Both"));
      if (url === `${FILES_URL}/${hex(0x322)}`) {
        return json(
          JSON.stringify({
            fileType: "notebook",
            pageCount: 1,
            cPages: { pages: [{ id: pageId, idx: { value: "ba" } }] },
          }),
        );
      }
      if (url === `${FILES_URL}/${hex(0x323)}`) {
        return new Response(
          Buffer.from(writeRm({ paragraphs: [{ text: "nested" }] })),
        );
      }
      if (url === `${FILES_URL}/${hex(0x324)}`) {
        return new Response(
          Buffer.from(writeRm({ paragraphs: [{ text: "exact" }] })),
        );
      }
      throw new Error(`unexpected url ${url}`);
    });
    await expect(readDocument(id)).resolves.toMatchObject({
      pages: [{ page: 1, text: "exact" }],
    });
  });
});
