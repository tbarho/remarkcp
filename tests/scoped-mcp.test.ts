import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/mcp/route";
import { resetRemarkableClient } from "@/lib/remarkable";
import { searchPages } from "@/lib/page-index/search";
import { fakeCloud, type Seed } from "./fake-cloud";
import { resetBlob } from "./fake-blob";
import { DOC, OTHER, notebook } from "./device-page";
import { makePng, rect } from "./make-png";

vi.mock("@vercel/blob", () => import("./fake-blob"));
vi.mock("@/lib/page-index/search", () => ({ searchPages: vi.fn(async () => []) }));

const MASTER = "master-secret";
const tok = (name: string) => `${name}-token-0123456789abcdef0123456789`;
const T = { nb: tok("nb"), folder: tok("folder"), write: tok("write"), other: tok("other"), empty: tok("empty") };
const PNG = makePng(200, 100, rect(20, 20, 160, 10)).toString("base64");

const HIDDEN = "a0000000-hidden";
const F = "a0000001-folder-f";
const SUB = "a0000002-sub";
const EMPTY = "a0000003-empty";
const D_F = "b0000001";
const D_SUB = "b0000002";
const D_HIDDEN = "b0000003";
const D_TRASH = "b0000004";

const folder = (id: string, name: string, parent: string): Seed => ({
  id,
  meta: { visibleName: name, type: "CollectionType", parent },
});
const doc = (id: string, name: string, parent: string) =>
  notebook({ id, meta: { visibleName: name, type: "DocumentType", parent } });

const library = (): Seed[] => [
  folder(HIDDEN, "Hidden Folder", ""),
  folder(F, "Folder F", HIDDEN),
  folder(SUB, "Sub", F),
  folder(EMPTY, "Empty", ""),
  doc(D_F, "Doc 1", F),
  doc(D_SUB, "Doc 2", SUB),
  doc(D_HIDDEN, "Doc 3", HIDDEN),
  doc(D_TRASH, "Doc 4", "trash"),
  doc(DOC, "Doc 5", ""),
  doc(OTHER, "Doc 6", ""),
];

const scopedConfig = [
  { label: "nb-agent", token: T.nb, notebooks: [DOC] },
  { label: "folder-agent", token: T.folder, folders: [F] },
  { label: "write-agent", token: T.write, notebooks: [DOC], folders: [F], allowWrites: true },
  { label: "other-agent", token: T.other, notebooks: [OTHER, D_TRASH], allowWrites: true },
  { label: "empty-agent", token: T.empty, folders: [EMPTY] },
];

let cloud: ReturnType<typeof fakeCloud>;
let info: { mock: { calls: unknown[][] } };

beforeEach(() => {
  process.env.REMARKCP_AUTH_SECRET = MASTER;
  process.env.REMARKCP_SCOPED_TOKENS = JSON.stringify(scopedConfig);
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  process.env.REMARKCP_ENABLE_WRITES = "true";
  process.env.REMARKCP_STROKE_WRITE_IDS = `${DOC},${OTHER}`;
  process.env.BLOB_STORE_ID = "fixture-store";
  process.env.DATABASE_URL = "postgres://u:p@localhost:5432/none";
  resetBlob();
  cloud = fakeCloud(library());
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.mocked(searchPages).mockClear();
});

afterEach(() => {
  for (const key of ["REMARKCP_SCOPED_TOKENS", "REMARKCP_ENABLE_WRITES", "REMARKCP_STROKE_WRITE_IDS", "REMARKABLE_TOKEN", "BLOB_STORE_ID"]) {
    delete process.env[key];
  }
  resetRemarkableClient();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let rpcId = 0;

function send(token: string | undefined, method: string, params: unknown) {
  return POST(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    }),
  );
}

async function call(token: string, name: string, args: unknown = {}) {
  const res = await send(token, "tools/call", { name, arguments: args });
  const text = (await res.text()).trim();
  const line = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
  const result = (JSON.parse(line) as { result: { content: { text: string }[]; isError?: boolean } }).result;
  return { isError: result.isError ?? false, text: result.content[0].text };
}

const json = async (token: string, name: string, args?: unknown) => JSON.parse((await call(token, name, args)).text);
type Item = { id: string; name: string; path: string; type: string };
const listed = async (token: string, args: unknown = {}) => (await json(token, "list_documents", args)) as Item[];
const ids = (items: Item[]) => items.map((i) => i.id).sort();

describe("/mcp auth", () => {
  it("401 without a token or with a wrong one, with and without scoped tokens configured", async () => {
    for (const token of [undefined, "wrong"]) {
      const res = await send(token, "tools/list", {});
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
    }
    delete process.env.REMARKCP_SCOPED_TOKENS;
    expect((await send(T.nb, "tools/list", {})).status).toBe(401);
    expect((await send(MASTER, "tools/list", {})).status).toBe(200);
  });

  it("a broken scoped config rejects scoped tokens with a plain 401, keeps master and shows the hint in master status", async () => {
    process.env.REMARKCP_SCOPED_TOKENS = JSON.stringify([{ label: "x", token: T.nb }, { token: T.nb }]);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const token of [undefined, "wrong", T.nb]) {
      const res = await send(token, "tools/list", {});
      expect(res.status).toBe(401);
      expect(await res.text()).toBe("Unauthorized");
    }
    expect((await send(MASTER, "tools/list", {})).status).toBe(200);
    expect(await json(MASTER, "status")).toMatchObject({
      remarkableConnected: true,
      scopedTokensConfig: "invalid: entry 1 (x) needs a notebook or folder id",
    });
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain(T.nb);
  });
});

describe("master token", () => {
  it("keeps full access", async () => {
    expect(ids(await listed(MASTER))).toEqual([HIDDEN, EMPTY, DOC, OTHER].sort());
    const status = await json(MASTER, "status");
    expect(status.remarkableConnected).toBe(true);
    expect(status).not.toHaveProperty("scopedTokensConfig");
    expect((await json(MASTER, "read_document", { id: D_HIDDEN })).pages).toBeDefined();
    const created = await json(MASTER, "create_folder", { name: "Master made" });
    expect(created.id).toBeTruthy();
    expect(ids(await listed(MASTER))).toContain(created.id);
  });
});

describe("scoped reads", () => {
  it("a notebook token sees only that notebook", async () => {
    const root = await listed(T.nb);
    expect(root).toEqual([expect.objectContaining({ id: DOC, path: "/Doc 5" })]);
    expect(ids(await json(T.nb, "search_documents", { query: "doc" }))).toEqual([DOC]);
    expect((await json(T.nb, "read_document", { id: DOC })).pages).toBeDefined();
    const render = await call(T.nb, "render_page", { id: DOC, page: 1 });
    expect(render.isError).toBe(false);
  });

  it("a folder token sees the folder, its subfolders and documents, with paths from the scope root", async () => {
    const root = await listed(T.folder);
    expect(root).toEqual([expect.objectContaining({ id: F, path: "/Folder F", type: "folder" })]);
    const inside = await listed(T.folder, { folder: F });
    expect(inside.map((i) => [i.id, i.path])).toEqual([
      [SUB, "/Folder F/Sub"],
      [D_F, "/Folder F/Doc 1"],
    ]);
    expect((await listed(T.folder, { folder: "/Folder F/Sub" })).map((i) => i.path)).toEqual(["/Folder F/Sub/Doc 2"]);
    const found = (await json(T.folder, "search_documents", { query: "Doc" })) as Item[];
    expect(found.map((i) => i.path).sort()).toEqual(["/Folder F/Doc 1", "/Folder F/Sub/Doc 2"]);
    const everything = JSON.stringify([root, inside, found]);
    expect(everything).not.toContain("Hidden");
    expect(everything).not.toContain(HIDDEN);
    expect((await json(T.folder, "read_document", { id: D_SUB })).pages).toBeDefined();
  });

  it("a document added to the folder after config is visible on the next call", async () => {
    expect(ids(await listed(T.folder, { folder: F }))).toEqual([SUB, D_F].sort());
    cloud = fakeCloud([...library(), doc("b0000009", "Doc 9", SUB)]);
    resetRemarkableClient();
    expect(ids(await listed(T.folder, { folder: SUB }))).toEqual([D_SUB, "b0000009"].sort());
    expect((await json(T.folder, "read_document", { id: "b0000009" })).pages).toBeDefined();
  });

  it("an out of scope id is exactly a missing id, for every read tool", async () => {
    const missing = await call(T.folder, "read_document", { id: "no-such-id" });
    expect(missing.isError).toBe(true);
    expect(JSON.parse(missing.text)).toEqual({ error: "not_found" });
    for (const id of [D_HIDDEN, DOC, D_TRASH, HIDDEN]) {
      expect(await call(T.folder, "read_document", { id })).toEqual(missing);
      expect(await call(T.folder, "render_page", { id, page: 1 })).toEqual(
        await call(T.folder, "render_page", { id: "no-such-id", page: 1 }),
      );
    }
    for (const folder of [HIDDEN, "/Hidden Folder", "/Hidden Folder/Folder F", "no-such-folder"]) {
      const res = await call(T.folder, "list_documents", { folder });
      expect(res).toEqual(await call(T.folder, "list_documents", { folder: "no-such-folder" }));
      expect(JSON.parse(res.text)).toEqual({ error: "not_found" });
    }
    expect(await listed(T.folder, { folder: "trash", includeTrash: true })).toEqual([]);
  });

  it("a trashed notebook is out of scope even when listed", async () => {
    const res = await call(T.other, "read_document", { id: D_TRASH });
    expect(JSON.parse(res.text)).toEqual({ error: "not_found" });
    expect(ids(await listed(T.other))).toEqual([OTHER]);
  });

  it("status hides the deployment and reports the label and write ability", async () => {
    expect(await json(T.nb, "status")).toEqual({ name: "remarkcp", version: "0.1.0", readOnly: true, tokenLabel: "nb-agent", scope: { notebooks: [DOC], folders: [] } });
    expect(await json(T.write, "status")).toMatchObject({ readOnly: false, tokenLabel: "write-agent" });
    process.env.REMARKCP_ENABLE_WRITES = "false";
    expect(await json(T.write, "status")).toMatchObject({ readOnly: true });
  });

  it("search_pages only ranks in-scope documents, and an empty scope never queries", async () => {
    vi.mocked(searchPages).mockResolvedValue([]);
    await json(T.folder, "search_pages", { query: "plan" });
    const scoped = vi.mocked(searchPages).mock.calls[0];
    expect(scoped.slice(0, 2)).toEqual(["plan", 10]);
    expect([...scoped[2]!].sort()).toEqual([D_F, D_SUB]);
    await json(T.nb, "search_pages", { query: "plan", limit: 3 });
    expect(vi.mocked(searchPages).mock.calls[1]).toEqual(["plan", 3, [DOC]]);
    await json(MASTER, "search_pages", { query: "plan" });
    expect(vi.mocked(searchPages).mock.calls[2]).toEqual(["plan", 10, undefined]);
    vi.mocked(searchPages).mockClear();
    expect(await json(T.empty, "search_pages", { query: "plan" })).toEqual([]);
    expect(searchPages).not.toHaveBeenCalled();
  });
});

describe("scoped writes", () => {
  const putsAfter = async (fn: () => Promise<unknown>) => {
    const before = cloud.puts().length;
    await fn();
    return cloud.puts().length - before;
  };

  it("generic writes are master only", async () => {
    for (const [tool, args] of [
      ["create_folder", { name: "X" }],
      ["upload_document", { title: "X", content: "hi", format: "markdown" }],
      ["move_document", { id: DOC, parent: F }],
    ] as const) {
      for (const token of [T.nb, T.write]) {
        let res!: Awaited<ReturnType<typeof call>>;
        expect(await putsAfter(async () => (res = await call(token, tool, args)))).toBe(0);
        expect(res.isError).toBe(true);
        expect(JSON.parse(res.text)).toEqual({
          error: "forbidden",
          message: `this token is scoped; ${tool} needs the master token`,
        });
      }
    }
    expect((await call(MASTER, "move_document", { id: DOC, parent: F })).isError).toBe(false);
  });

  it("notebook writes are denied by default, whatever the id", async () => {
    const calls: [string, unknown][] = [
      ["backup_document", { id: DOC }],
      ["backup_document", { id: "no-such-id" }],
      ["write_page_strokes", { id: DOC, page: 1, text: "HI" }],
      ["write_page_text", { id: DOC, page: 2, text: "HI" }],
      ["add_image_page", { id: DOC, png: PNG, expectedPageCount: 0, parent: F }],
      ["restore_document", { backupId: "20260101T000000Z-00000000-0000-0000-0000-000000000000" }],
    ];
    for (const [tool, args] of calls) {
      const res = await call(T.nb, tool, args);
      expect(JSON.parse(res.text)).toEqual({ error: "forbidden", message: "this token is read only; its REMARKCP_SCOPED_TOKENS entry needs allowWrites: true" });
    }
    expect(cloud.puts()).toHaveLength(0);
  });

  it("allowWrites plus scope plus allowlist allows backup, text write and restore", async () => {
    const backup = await json(T.write, "backup_document", { id: DOC });
    expect(backup.backupId).toBeTruthy();
    const wrote = await call(T.write, "write_page_text", { id: DOC, page: 2, text: "Hello" });
    expect(wrote.isError).toBe(false);
    const restored = await json(T.write, "restore_document", { backupId: backup.backupId });
    expect(restored).toMatchObject({ docId: DOC, restored: true });
  });

  it("allowWrites plus scope plus allowlist allows stroke writes", async () => {
    const wrote = await call(T.write, "write_page_strokes", { id: DOC, page: 1, text: "HI" });
    expect(wrote.isError).toBe(false);
  });

  it("an out of scope notebook reads as a missing one, a listed one off the allowlist is denied", async () => {
    const outside = await call(T.write, "backup_document", { id: OTHER });
    expect(JSON.parse(outside.text)).toEqual({ error: "not_found" });
    expect(await call(T.write, "backup_document", { id: "no-such-id" })).toEqual(outside);
    process.env.REMARKCP_STROKE_WRITE_IDS = OTHER;
    const unlisted = await call(T.write, "backup_document", { id: DOC });
    expect(JSON.parse(unlisted.text)).toEqual({ error: "forbidden", message: "document not enabled for stroke writes; its id must be in REMARKCP_STROKE_WRITE_IDS" });
    expect((await call(T.other, "backup_document", { id: OTHER })).isError).toBe(false);
  });

  it("restore of an out of scope notebook reads as an unknown backupId", async () => {
    const { backupId } = await json(MASTER, "backup_document", { id: DOC });
    const unknown = await call(T.other, "restore_document", { backupId: "20260101T000000Z-00000000-0000-0000-0000-000000000000" });
    const outside = await call(T.other, "restore_document", { backupId });
    expect(JSON.parse(outside.text)).toEqual({ error: "not_found", message: "backup not found" });
    expect(outside).toEqual(unknown);
  });

  it("add_image_page needs a parent folder in scope", async () => {
    const args = { id: DOC, png: PNG, expectedPageCount: 0 };
    const noParent = await call(T.write, "add_image_page", args);
    expect(JSON.parse(noParent.text)).toEqual({
      error: "forbidden",
      message: "add_image_page needs a parent folder id in scope for this token (a notebook only scope cannot use it)",
    });
    const outside = await call(T.write, "add_image_page", { ...args, parent: EMPTY });
    expect(JSON.parse(outside.text)).toEqual({ error: "not_found" });
    expect(cloud.puts()).toHaveLength(0);
    const ok = await json(T.write, "add_image_page", { ...args, parent: SUB });
    expect(ok.parent).toBe(SUB);
    expect(ids(await listed(T.write, { folder: SUB }))).toContain(ok.id);
    // Master may still use the root.
    expect((await call(MASTER, "add_image_page", args)).isError).toBe(false);
  });
});

describe("discoverability", () => {
  it("add_image_page says a scoped token must pass a parent folder in scope", async () => {
    const text = (await (await send(T.write, "tools/list", {})).text()).trim();
    const line = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
    const tools = (JSON.parse(line) as { result: { tools: { name: string; description: string }[] } }).result.tools;
    expect(tools.find((t) => t.name === "add_image_page")!.description).toContain("scoped token must give a folder id inside its scope");
  });
});

describe("single id checks", () => {
  const gets = () => cloud.requests.filter((r) => r.method === "GET").length;

  it("a scoped read walks parents instead of loading the library, and out of scope still equals missing", async () => {
    await json(MASTER, "list_documents");
    const full = gets();
    expect(full).toBe(2 + 2 * library().length);
    cloud.requests.length = 0;
    await json(T.folder, "read_document", { id: D_SUB });
    const scopedRead = gets();
    cloud.requests.length = 0;
    await json(MASTER, "read_document", { id: D_SUB });
    const masterRead = gets();
    // root + index, then D_SUB, SUB, F (root), HIDDEN, plus the read itself
    expect(scopedRead - masterRead).toBe(2 + 2 * 4);
    expect(scopedRead).toBeLessThan(full);

    const hidden = await call(T.folder, "read_document", { id: D_HIDDEN });
    const missing = await call(T.folder, "read_document", { id: "nope" });
    expect(hidden).toEqual(missing);
    expect(JSON.parse(hidden.text)).toEqual({ error: "not_found" });
  });

  it("add_image_page walks id and parent over one shared root index", async () => {
    const rootGets = () => cloud.requests.filter((r) => r.method === "GET" && r.url.endsWith("/sync/v4/root")).length;
    const args = { id: DOC, png: PNG, expectedPageCount: 1, parent: F };
    await json(MASTER, "add_image_page", args);
    const master = rootGets();
    cloud.requests.length = 0;
    await json(T.write, "add_image_page", args);
    expect(rootGets() - master).toBe(1);
  });
});

describe("default deny", () => {
  it("a tool not on the scope aware list is forbidden to scoped tokens but works for master", async () => {
    const { audit } = await import("@/app/mcp/guard");
    const registered = new Map<string, (...args: unknown[]) => unknown>();
    const server = { registerTool: (name: string, _config: unknown, cb: (...args: unknown[]) => unknown) => registered.set(name, cb) };
    audit(server as never);
    server.registerTool("brand_new_tool", {}, async () => ({ content: [{ type: "text", text: "ran" }] }));
    const ctx = (access: object) => ({ http: { authInfo: { extra: { access } } } });
    const cb = registered.get("brand_new_tool")!;
    const denied = (await cb(ctx({ label: "nb-agent", scope: { notebooks: [DOC], folders: [], allowWrites: true } }))) as { isError: boolean; content: { text: string }[] };
    expect(denied.isError).toBe(true);
    expect(JSON.parse(denied.content[0].text).error).toBe("forbidden");
    expect(await cb(ctx({ label: "master" }))).toEqual({ content: [{ type: "text", text: "ran" }] });
  });
});

describe("audit log", () => {
  const lines = () => info.mock.calls.map(([line]: unknown[]) => JSON.parse(line as string) as Record<string, unknown>);

  it("logs one line per call with label, tool, outcome and latency, and nothing else", async () => {
    await call(MASTER, "status");
    await call(T.folder, "read_document", { id: D_F });
    await call(T.folder, "read_document", { id: DOC });
    await call(T.nb, "create_folder", { name: "Secret Name" });
    await call(MASTER, "render_page", { id: DOC, page: 99 });
    expect(lines().map((l) => [l.tokenLabel, l.tool, l.outcome])).toEqual([
      ["master", "status", "ok"],
      ["folder-agent", "read_document", "ok"],
      ["folder-agent", "read_document", "not_found"],
      ["nb-agent", "create_folder", "denied"],
      ["master", "render_page", "error"],
    ]);
    for (const line of lines()) {
      expect(Object.keys(line).sort()).toEqual(["event", "latencyMs", "outcome", "tokenLabel", "tool"]);
      expect(line.event).toBe("mcp_tool");
      expect(line.latencyMs).toBeGreaterThanOrEqual(0);
    }
    const raw = JSON.stringify(info.mock.calls);
    for (const secret of [MASTER, ...Object.values(T), DOC, D_F, "Secret Name", "Doc 5"]) {
      expect(raw).not.toContain(secret);
    }
  });
});
