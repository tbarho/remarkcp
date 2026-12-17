import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/mcp/route";
import { resetRemarkableClient } from "@/lib/remarkable";
import { schemaReady } from "@/lib/page-index";
import { searchPages } from "@/lib/page-index/search";
import { writeLine, writeRm } from "./rm-write";

vi.mock("@/lib/page-index/search", () => ({ searchPages: vi.fn() }));
vi.mock("@/lib/page-index", async () => {
  const actual = await vi.importActual<typeof import("@/lib/page-index")>("@/lib/page-index");
  return { ...actual, schemaReady: vi.fn(async () => true) };
});

const SECRET = "test-secret";
const URL = "http://localhost/mcp";

beforeEach(() => {
  process.env.REMARKCP_AUTH_SECRET = SECRET;
  delete process.env.REMARKABLE_TOKEN;
});

afterEach(() => {
  process.env.REMARKCP_AUTH_SECRET = SECRET;
  delete process.env.REMARKABLE_TOKEN;
  resetRemarkableClient();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function jsonHeaders(extra: HeadersInit = {}): HeadersInit {
  return {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    ...extra,
  };
}

function post(body: unknown, extra: HeadersInit = {}) {
  return POST(
    new Request(URL, {
      method: "POST",
      headers: jsonHeaders(extra),
      body: JSON.stringify(body),
    }),
  );
}

function parseRpc(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed) as Record<string, unknown>;
  const line = trimmed.split("\n").find((entry) => entry.startsWith("data:"));
  if (!line) throw new Error(`response is not JSON-RPC: ${trimmed.slice(0, 200)}`);
  return JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
}

describe("/mcp", () => {
  it("returns 503 when the auth secret is unset", async () => {
    delete process.env.REMARKCP_AUTH_SECRET;
    const res = await post({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(res.status).toBe(503);
  });

  it("returns 401 when the bearer token is missing", async () => {
    const res = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "vitest", version: "0" },
      },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("returns 401 when the bearer token is wrong", async () => {
    const res = await post(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "vitest", version: "0" },
        },
      },
      { authorization: "Bearer wrong-token" },
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("initializes and lists the status tool", async () => {
    const auth = { authorization: `Bearer ${SECRET}` };
    const init = await post(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "vitest", version: "0" },
        },
      },
      auth,
    );
    expect(init.status).toBe(200);
    const initBody = parseRpc(await init.text());
    const serverInfo = (initBody.result as { serverInfo: { name: string; version: string } })
      .serverInfo;
    expect(serverInfo.name).toBe("remarkcp");
    expect(serverInfo.version).toBe("0.1.0");

    const list = await post(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      auth,
    );
    expect(list.status).toBe(200);
    const listBody = parseRpc(await list.text());
    const tools = (
      listBody.result as {
        tools: { name: string; annotations?: { readOnlyHint?: boolean } }[];
      }
    ).tools;
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "list_documents",
      "read_document",
      "render_page",
      "search_documents",
      ...(process.env.DATABASE_URL ? ["search_pages"] : []),
      "status",
    ]);
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    expect(byName.list_documents.annotations?.readOnlyHint).toBe(true);
    expect(byName.read_document.annotations?.readOnlyHint).toBe(true);
    expect(byName.render_page.annotations?.readOnlyHint).toBe(true);
    expect(byName.search_documents.annotations?.readOnlyHint).toBe(true);
  });

  it.each([
    ["registers", "postgres://u:p@db.invalid:5432/app", ["search_pages"]],
    ["does not register", undefined, []],
  ])("%s search_pages by DATABASE_URL", async (_name, url, expected) => {
    vi.stubEnv("DATABASE_URL", url ?? "");
    const list = await post(
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { authorization: `Bearer ${SECRET}` },
    );
    const tools = (parseRpc(await list.text()).result as { tools: { name: string }[] }).tools;
    expect(tools.map((tool) => tool.name).filter((name) => name === "search_pages")).toEqual(expected);
  });

  it("search_pages returns hits and maps failures to unavailable", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://u:p@db.invalid:5432/app");
    const hit = { notebookId: "nb1", pageId: "p1", provenance: "ocr", snippet: "groceries" };
    vi.mocked(searchPages).mockResolvedValueOnce([hit]);
    const call = (id: number, args: Record<string, unknown>) =>
      post(
        { jsonrpc: "2.0", id, method: "tools/call", params: { name: "search_pages", arguments: args } },
        { authorization: `Bearer ${SECRET}` },
      );

    const ok = parseRpc(await (await call(1, { query: "groceries" })).text());
    const okContent = (ok.result as { content: { text: string }[] }).content;
    expect(JSON.parse(okContent[0].text)).toEqual([hit]);
    expect(searchPages).toHaveBeenCalledWith("groceries", 10, undefined);

    vi.mocked(searchPages).mockRejectedValueOnce(new Error("connection refused postgres://secret"));
    const bad = parseRpc(await (await call(2, { query: "x", limit: 3 })).text());
    const badResult = bad.result as { isError: boolean; content: { text: string }[] };
    expect(badResult.isError).toBe(true);
    expect(JSON.parse(badResult.content[0].text)).toEqual({ error: "unavailable" });
    expect(searchPages).toHaveBeenLastCalledWith("x", 3, undefined);
  });

  it("calls status without exposing the reMarkable token", async () => {
    vi.mocked(schemaReady).mockClear();
    process.env.REMARKABLE_TOKEN = "must-not-appear";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("fixture-user-token", { status: 200 })),
    );
    const res = await post(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "status", arguments: {} },
      },
      { authorization: `Bearer ${SECRET}` },
    );
    expect(res.status).toBe(200);
    const body = parseRpc(await res.text());
    const content = (body.result as { content: { type: string; text: string }[] }).content;
    const payload = JSON.parse(content[0].text) as Record<string, unknown>;
    expect(payload).toEqual({
      name: "remarkcp",
      version: "0.1.0",
      readOnly: true,
      writesEnabled: false,
      remarkableTokenConfigured: true,
      remarkableConnected: true,
      remarkableError: null,
      pageSearchAvailable: Boolean(process.env.DATABASE_URL),
    });
    expect(schemaReady).toHaveBeenCalledTimes(process.env.DATABASE_URL ? 1 : 0);
    expect(JSON.stringify(payload)).not.toContain("must-not-appear");
    expect(JSON.stringify(payload)).not.toContain("fixture-user-token");
  });

  it.each<[string, string | undefined, () => Promise<boolean>, boolean]>([
    ["no DATABASE_URL", undefined, async () => true, false],
    ["schema applied", "postgres://u:p@db.invalid:5432/app", async () => true, true],
    ["schema missing", "postgres://u:p@db.invalid:5432/app", async () => false, false],
    ["database unreachable", "postgres://u:p@db.invalid:5432/app", async () => { throw new Error("ENOTFOUND"); }, false],
  ])("status reports pageSearchAvailable with %s", async (_name, url, ready, expected) => {
    vi.stubEnv("DATABASE_URL", url ?? "");
    vi.mocked(schemaReady).mockReset().mockImplementation(ready);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
    const res = await post(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "status", arguments: {} } },
      { authorization: `Bearer ${SECRET}` },
    );
    const content = (parseRpc(await res.text()).result as { content: { text: string }[] }).content;
    expect(JSON.parse(content[0].text).pageSearchAvailable).toBe(expected);
    expect(schemaReady).toHaveBeenCalledTimes(url ? 1 : 0);
  });

  it("reports remarkableConnected false with a short error class", async () => {
    process.env.REMARKABLE_TOKEN = "must-not-appear";
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("raw-forbidden-body", {
            status: 401,
            headers: { "www-authenticate": "Bearer realm=cloud" },
          }),
      ),
    );
    const res = await post(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "status", arguments: {} },
      },
      { authorization: `Bearer ${SECRET}` },
    );
    expect(res.status).toBe(200);
    const body = parseRpc(await res.text());
    const content = (body.result as { content: { type: string; text: string }[] }).content;
    const payload = JSON.parse(content[0].text) as Record<string, unknown>;
    expect(payload.remarkableConnected).toBe(false);
    expect(payload.remarkableError).toBe("unauthorized");
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("must-not-appear");
    expect(serialized).not.toContain("raw-forbidden-body");
    expect(serialized).not.toContain("www-authenticate");
  });

  it("reports unconfigured when REMARKABLE_TOKEN is unset", async () => {
    const res = await post(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "status", arguments: {} },
      },
      { authorization: `Bearer ${SECRET}` },
    );
    expect(res.status).toBe(200);
    const body = parseRpc(await res.text());
    const content = (body.result as { content: { type: string; text: string }[] }).content;
    const payload = JSON.parse(content[0].text) as Record<string, unknown>;
    expect(payload).toMatchObject({
      remarkableTokenConfigured: false,
      remarkableConnected: false,
      remarkableError: "unconfigured",
    });
  });

  it("returns 401 for a bare scheme without a token", async () => {
    for (const header of ["Bearer", `Basic ${SECRET}`]) {
      const res = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: header });
      expect(res.status).toBe(401);
    }
  });

  it("returns 405 for GET", async () => {
    const res = await GET(
      new Request(URL, {
        method: "GET",
        headers: { authorization: `Bearer ${SECRET}` },
      }),
    );
    expect(res.status).toBe(405);
  });
});

const USER_TOKEN_URL =
  "https://webapp-prod.cloud.remarkable.engineering/token/json/2/user/new";
const ROOT_URL = "https://internal.cloud.remarkable.com/sync/v4/root";
const FILES_URL = "https://internal.cloud.remarkable.com/sync/v3/files";
const ROOT_HASH = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DOC_HASH = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const FOLDER_HASH = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const DOC_META_HASH = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
const FOLDER_META_HASH =
  "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
const fixtures = path.join(__dirname, "fixtures/remarkable");
const fixture = (name: string) =>
  readFileSync(path.join(fixtures, name), "utf8");

function mockLibraryFetch() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (new Headers(init?.headers).get("rm-filename") === "index") {
      return new Response("", { status: 400 });
    }
    if (url === USER_TOKEN_URL) return new Response("fixture-user-token");
    if (url === ROOT_URL) return new Response(fixture("root.json"));
    if (url === `${FILES_URL}/${ROOT_HASH}`) return new Response(fixture("root.index"));
    if (url === `${FILES_URL}/${DOC_HASH}`) return new Response(fixture("doc.index"));
    if (url === `${FILES_URL}/${FOLDER_HASH}`) {
      return new Response(fixture("folder.index"));
    }
    if (url === `${FILES_URL}/${DOC_META_HASH}`) {
      return new Response(fixture("doc.metadata.json"));
    }
    if (url === `${FILES_URL}/${FOLDER_META_HASH}`) {
      return new Response(fixture("folder.metadata.json"));
    }
    throw new Error(`unexpected url ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function callTool(name: string, args: Record<string, unknown>, id: number) {
  return post(
    {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    },
    { authorization: `Bearer ${SECRET}` },
  );
}

async function toolPayload(res: Response) {
  const body = parseRpc(await res.text());
  const result = body.result as {
    content: { type: string; text: string }[];
    isError?: boolean;
  };
  return {
    isError: result.isError === true,
    data: JSON.parse(result.content[0].text) as unknown,
  };
}

describe("/mcp list and search tools", () => {
  it("lists root documents through the authed route", async () => {
    process.env.REMARKABLE_TOKEN = "must-not-appear";
    mockLibraryFetch();
    const res = await callTool("list_documents", {}, 10);
    expect(res.status).toBe(200);
    const payload = await toolPayload(res);
    expect(payload.isError).toBe(false);
    expect(payload.data).toEqual([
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
    expect(JSON.stringify(payload.data)).not.toContain("must-not-appear");
  });

  it("searches by name through the authed route", async () => {
    process.env.REMARKABLE_TOKEN = "must-not-appear";
    mockLibraryFetch();
    const res = await callTool("search_documents", { query: "weekly" }, 11);
    expect(res.status).toBe(200);
    const payload = await toolPayload(res);
    expect(payload.isError).toBe(false);
    expect(payload.data).toEqual([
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

  it("returns not_found for an unknown folder without leaking tokens", async () => {
    process.env.REMARKABLE_TOKEN = "must-not-appear";
    mockLibraryFetch();
    const res = await callTool(
      "list_documents",
      { folder: "/Missing" },
      12,
    );
    expect(res.status).toBe(200);
    const payload = await toolPayload(res);
    expect(payload.isError).toBe(true);
    expect(payload.data).toEqual({ error: "not_found" });
    expect(JSON.stringify(payload.data)).not.toContain("must-not-appear");
  });

  it("reads a notebook through the authed route", async () => {
    process.env.REMARKABLE_TOKEN = "must-not-appear";
    const nbId = "33333333-3333-3333-3333-333333333333";
    const pageId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1";
    const rootHash = "a".repeat(64);
    const nbHash = "b".repeat(64);
    const metaHash = "c".repeat(64);
    const contentHash = "d".repeat(64);
    const rmHash = "e".repeat(64);
    const rm = writeRm({ paragraphs: [{ text: "Hello" }] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (new Headers(init?.headers).get("rm-filename") === "index") {
          return new Response("", { status: 400 });
        }
        if (url === USER_TOKEN_URL) return new Response("fixture-user-token");
        if (url === ROOT_URL) return new Response(JSON.stringify({ hash: rootHash }));
        if (url === `${FILES_URL}/${rootHash}`) {
          return new Response(`3\n${nbHash}:0:${nbId}:0:1\n`);
        }
        if (url === `${FILES_URL}/${nbHash}`) {
          return new Response(
            `3\n${metaHash}:0:${nbId}.metadata:0:1\n${contentHash}:0:${nbId}.content:0:1\n${rmHash}:0:${pageId}.rm:0:1\n`,
          );
        }
        if (url === `${FILES_URL}/${metaHash}`) {
          return new Response(
            JSON.stringify({
              visibleName: "Hello notes",
              type: "DocumentType",
              parent: "",
              lastModified: "1700000000000",
              deleted: false,
            }),
          );
        }
        if (url === `${FILES_URL}/${contentHash}`) {
          return new Response(
            JSON.stringify({
              fileType: "notebook",
              pageCount: 1,
              pages: [pageId],
            }),
          );
        }
        if (url === `${FILES_URL}/${rmHash}`) return new Response(Buffer.from(rm));
        throw new Error(`unexpected url ${url}`);
      }),
    );
    const res = await callTool("read_document", { id: nbId }, 14);
    expect(res.status).toBe(200);
    const payload = await toolPayload(res);
    expect(payload.isError).toBe(false);
    expect(payload.data).toEqual({
      id: nbId,
      name: "Hello notes",
      fileType: "notebook",
      pageCount: 1,
      pages: [{ page: 1, text: "Hello", highlights: [] }],
    });
    expect(JSON.stringify(payload.data)).not.toContain("must-not-appear");
  });

  function mockNotebookWithInk() {
    const nbId = "33333333-3333-3333-3333-333333333333";
    const pageId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1";
    const rootHash = "a".repeat(64);
    const nbHash = "b".repeat(64);
    const metaHash = "c".repeat(64);
    const contentHash = "d".repeat(64);
    const rmHash = "e".repeat(64);
    const rm = writeRm({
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
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (new Headers(init?.headers).get("rm-filename") === "index") {
        return new Response("", { status: 400 });
      }
      if (url === USER_TOKEN_URL) return new Response("fixture-user-token");
      if (url === ROOT_URL) return new Response(JSON.stringify({ hash: rootHash }));
      if (url === `${FILES_URL}/${rootHash}`) {
        return new Response(`3\n${nbHash}:0:${nbId}:0:1\n`);
      }
      if (url === `${FILES_URL}/${nbHash}`) {
        return new Response(
          `3\n${metaHash}:0:${nbId}.metadata:0:1\n${contentHash}:0:${nbId}.content:0:1\n${rmHash}:0:${pageId}.rm:0:1\n`,
        );
      }
      if (url === `${FILES_URL}/${metaHash}`) {
        return new Response(
          JSON.stringify({
            visibleName: "Hello notes",
            type: "DocumentType",
            parent: "",
            lastModified: "1700000000000",
            deleted: false,
          }),
        );
      }
      if (url === `${FILES_URL}/${contentHash}`) {
        return new Response(
          JSON.stringify({
            fileType: "notebook",
            pageCount: 1,
            pages: [pageId],
          }),
        );
      }
      if (url === `${FILES_URL}/${rmHash}`) return new Response(Buffer.from(rm));
      throw new Error(`unexpected url ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    return { nbId, fetchMock };
  }

  it("renders a page PNG through the authed route", async () => {
    process.env.REMARKABLE_TOKEN = "must-not-appear";
    const { nbId, fetchMock } = mockNotebookWithInk();
    const res = await callTool("render_page", { id: nbId, page: 1 }, 16);
    expect(res.status).toBe(200);
    const body = parseRpc(await res.text());
    const result = body.result as {
      content: { type: string; text?: string; data?: string; mimeType?: string }[];
      isError?: boolean;
    };
    expect(result.isError).toBeFalsy();
    expect(result.content[0]).toEqual({
      type: "text",
      text: "Hello notes page 1",
    });
    expect(result.content[1]?.type).toBe("image");
    expect(result.content[1]?.mimeType).toBe("image/png");
    const png = Buffer.from(result.content[1]?.data ?? "", "base64");
    expect(png.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    expect(JSON.stringify(result.content)).not.toContain("must-not-appear");
    expect(fetchMock).toHaveBeenCalled();
  }, 20000);

  it("returns invalid_input for an out of range render_page", async () => {
    process.env.REMARKABLE_TOKEN = "must-not-appear";
    const { nbId } = mockNotebookWithInk();
    const res = await callTool("render_page", { id: nbId, page: 9 }, 17);
    expect(res.status).toBe(200);
    const payload = await toolPayload(res);
    expect(payload.isError).toBe(true);
    expect(payload.data).toEqual({ error: "invalid_input", message: "invalid page" });
  });

  it("returns not_found for read_document without leaking tokens", async () => {
    process.env.REMARKABLE_TOKEN = "must-not-appear";
    mockLibraryFetch();
    const res = await callTool("read_document", { id: "missing" }, 15);
    expect(res.status).toBe(200);
    const payload = await toolPayload(res);
    expect(payload.isError).toBe(true);
    expect(payload.data).toEqual({ error: "not_found" });
    expect(JSON.stringify(payload.data)).not.toContain("must-not-appear");
  });

  it("returns a clean unauthorized class, never the raw cloud body", async () => {
    process.env.REMARKABLE_TOKEN = "must-not-appear";
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("raw-forbidden-body", {
            status: 401,
            headers: { "www-authenticate": "Bearer realm=cloud" },
          }),
      ),
    );
    const res = await callTool("list_documents", {}, 13);
    expect(res.status).toBe(200);
    const payload = await toolPayload(res);
    expect(payload.isError).toBe(true);
    expect(payload.data).toEqual({ error: "unauthorized" });
    const serialized = JSON.stringify(payload.data);
    expect(serialized).not.toContain("must-not-appear");
    expect(serialized).not.toContain("raw-forbidden-body");
    expect(serialized).not.toContain("www-authenticate");
  });

  it("returns an error class when search cannot reach the cloud", async () => {
    process.env.REMARKABLE_TOKEN = "fixture-device-token";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
    const res = await callTool("search_documents", { query: "weekly" }, 14);
    const payload = await toolPayload(res);
    expect(payload.isError).toBe(true);
    expect(payload.data).toEqual({ error: "unavailable" });
  });
});
