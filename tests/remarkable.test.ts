import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RemarkableError,
  exchangeUserToken,
  listDocumentFiles,
  listDocuments,
  resetRemarkableClient,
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
});
