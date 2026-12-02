import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RemarkableError,
  exchangeUserToken,
  listDocumentFiles,
  listDocuments,
  listFolder,
  registerDevice,
  resetRemarkableClient,
  searchDocuments,
  type Document,
} from "@/lib/remarkable";

const USER_TOKEN_URL =
  "https://webapp-prod.cloud.remarkable.engineering/token/json/2/user/new";
const ROOT_URL = "https://internal.cloud.remarkable.com/sync/v4/root";
const FILES_URL = "https://internal.cloud.remarkable.com/sync/v3/files";
const DEVICE_TOKEN = "fixture-device-token";
const USER_TOKEN = "fixture-user-token";
const ROOT_HASH = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DOC_HASH = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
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
      if (url === ROOT_URL) return json(ROOT_JSON);
      if (url === `${FILES_URL}/${ROOT_HASH}`) return json(ROOT_INDEX);
      if (url === `${FILES_URL}/${DOC_HASH}`) return json(DOC_INDEX);
      if (url === `${FILES_URL}/${FOLDER_HASH}`) return json(FOLDER_INDEX);
      if (url === `${FILES_URL}/${DOC_META_HASH}`) return json(DOC_METADATA);
      if (url === `${FILES_URL}/${FOLDER_META_HASH}`) return json(FOLDER_METADATA);
      throw new Error(`unexpected url ${url}`);
    });

    await expect(listDocuments()).resolves.toEqual([
      {
        id: "11111111-1111-1111-1111-111111111111",
        name: "Weekly notes",
        type: "DocumentType",
        parent: "",
        lastModified: "2023-11-14T22:13:20.000Z",
        fileType: "pdf",
      },
      {
        id: "22222222-2222-2222-2222-222222222222",
        name: "Projects",
        type: "CollectionType",
        parent: "",
        lastModified: "2023-11-14T22:13:21.000Z",
        fileType: "",
      },
    ]);

    await expect(listDocumentFiles(DOC_HASH)).resolves.toEqual([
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
