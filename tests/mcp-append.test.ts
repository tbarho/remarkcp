import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/mcp/route";
import { resetRemarkableClient } from "@/lib/remarkable";
import { MAX_PNG_BASE64 } from "@/lib/rm/image";
import { fakeCloud, type Seed } from "./fake-cloud";
import { resetBlob } from "./fake-blob";
import { DOC, notebook } from "./device-page";
import { ROLL, pdfSeed } from "./append-doc";
import { makePng, rect } from "./make-png";

vi.mock("@vercel/blob", () => import("./fake-blob"));
vi.mock("@/lib/page-index/search", () => ({ searchPages: vi.fn(async () => []) }));

const MASTER = "master-secret";
const tok = (name: string) => `${name}-token-0123456789abcdef0123456789`;
const T = { append: tok("append"), both: tok("both"), plain: tok("plain"), other: tok("other"), folder: tok("folder") };
const PNG = makePng(200, 100, rect(20, 20, 160, 10)).toString("base64");
const FOLDER = "a0000001-folder";
const SECOND = "40000000-0000-0000-0000-000000000002";

const scopedConfig = [
  { label: "append-agent", token: T.append, notebooks: [ROLL], allowAppend: true },
  { label: "both-agent", token: T.both, notebooks: [ROLL], allowAppend: true, allowWrites: true },
  { label: "plain-agent", token: T.plain, notebooks: [ROLL] },
  { label: "other-agent", token: T.other, notebooks: [DOC], allowAppend: true },
  { label: "folder-agent", token: T.folder, folders: [FOLDER] },
];

let info: { mock: { calls: unknown[][] } };
let cloud: ReturnType<typeof fakeCloud>;

beforeEach(async () => {
  process.env.REMARKCP_AUTH_SECRET = MASTER;
  process.env.REMARKCP_SCOPED_TOKENS = JSON.stringify(scopedConfig);
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  process.env.REMARKCP_APPEND_IDS = `${ROLL},${DOC}`;
  process.env.BLOB_STORE_ID = "fixture-store";
  resetBlob();
  const folder: Seed = { id: FOLDER, meta: { visibleName: "F", type: "CollectionType", parent: "" } };
  const second = await pdfSeed({ id: SECOND, meta: { visibleName: "Second", type: "DocumentType", parent: FOLDER } });
  cloud = fakeCloud([await pdfSeed(), second, folder, notebook()]);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  info = vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  for (const key of ["REMARKCP_SCOPED_TOKENS", "REMARKCP_SCOPED_TOKEN_ONE", "REMARKCP_ENABLE_WRITES", "REMARKCP_STROKE_WRITE_IDS", "REMARKCP_APPEND_IDS", "REMARKABLE_TOKEN", "BLOB_STORE_ID"]) {
    delete process.env[key];
  }
  resetRemarkableClient();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let rpcId = 0;

async function rpc(token: string, method: string, params: unknown) {
  const res = await POST(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    }),
  );
  const text = (await res.text()).trim();
  const line = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
  return (JSON.parse(line) as { result: Record<string, unknown> }).result;
}

const toolNames = async () => ((await rpc(MASTER, "tools/list", {})) as { tools: { name: string }[] }).tools.map((t) => t.name);

async function call(token: string, name: string, args: unknown = {}) {
  const result = (await rpc(token, "tools/call", { name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  const text = result.content[0].text;
  // schema errors come back as plain text, tool errors as JSON
  return { isError: result.isError ?? false, body: (text.startsWith("{") ? JSON.parse(text) : { text }) as Record<string, unknown> };
}

const append = (token: string, extra: Record<string, unknown> = {}) =>
  call(token, "append_pdf_page", { id: ROLL, png: PNG, expectedPageCount: 2, ...extra });
const denied = (message: string) => ({ isError: true, body: { error: "forbidden", message } });
const unchanged = () => expect(cloud.puts()).toEqual([]);

describe("append_pdf_page registration", () => {
  it("M1: exists only with REMARKCP_APPEND_IDS, and needs neither writes nor the stroke list", async () => {
    const names = await toolNames();
    expect(names).toContain("append_pdf_page");
    for (const other of ["create_folder", "upload_document", "move_document", "backup_document", "write_page_strokes", "write_page_text", "add_image_page", "restore_document"]) {
      expect(names).not.toContain(other);
    }
    process.env.REMARKCP_APPEND_IDS = " , ";
    expect(await toolNames()).not.toContain("append_pdf_page");
    delete process.env.REMARKCP_APPEND_IDS;
    expect(await toolNames()).not.toContain("append_pdf_page");
  });

  it("M2: it registers beside the write tools without changing them", async () => {
    process.env.REMARKCP_ENABLE_WRITES = "true";
    process.env.REMARKCP_STROKE_WRITE_IDS = DOC;
    const names = await toolNames();
    expect(names).toEqual(expect.arrayContaining(["append_pdf_page", "create_folder", "write_page_strokes"]));
  });

  it("M3: input validation errors never reach the cloud", async () => {
    for (const bad of [
      { id: ROLL, expectedPageCount: 2 },
      { id: ROLL, png: "", expectedPageCount: 2 },
      { id: ROLL, png: PNG },
      { id: ROLL, png: "A".repeat(MAX_PNG_BASE64 + 4), expectedPageCount: 2 },
      { id: ROLL, pdf: "A".repeat(MAX_PNG_BASE64 + 4), expectedPageCount: 2 },
      { id: "x".repeat(81), png: PNG, expectedPageCount: 2 },
      { id: ROLL, png: PNG, expectedPageCount: 1.5 },
      { id: ROLL, png: PNG, expectedPageCount: -1 },
    ]) {
      expect((await call(MASTER, "append_pdf_page", bad)).isError).toBe(true);
    }
    unchanged();
    expect(cloud.requests).toEqual([]);
  });
});

describe("append_pdf_page access", () => {
  it("M4: master appends to an id in REMARKCP_APPEND_IDS", async () => {
    const res = await append(MASTER);
    expect(res.isError).toBe(false);
    expect(res.body).toMatchObject({ id: ROLL, pageCountBefore: 2, pageCountAfter: 3, verified: true });
  });

  it("M5: master is refused an id outside the list and a notebook inside it", async () => {
    expect(await append(MASTER, { id: SECOND })).toEqual(denied("document not enabled for append; its id must be in REMARKCP_APPEND_IDS"));
    const notebookRes = await append(MASTER, { id: DOC });
    expect(notebookRes).toEqual({ isError: true, body: { error: "invalid_input", message: "only PDF documents can be appended to" } });
    unchanged();
  });

  it("M6: the append token appends to its one document and logs a clean audit line", async () => {
    const res = await append(T.append);
    expect(res.body).toMatchObject({ pageCountAfter: 3, verified: true });
    const lines = info.mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(lines).toEqual([{ event: "mcp_tool", tokenLabel: "append-agent", tool: "append_pdf_page", outcome: "ok", latencyMs: expect.any(Number) }]);
    expect(JSON.stringify(lines)).not.toContain(ROLL);
    expect(JSON.stringify(lines)).not.toContain(T.append);
  });

  it("M7: no allowAppend is forbidden for any id, even with allowWrites", async () => {
    const message = "this token cannot append; its REMARKCP_SCOPED_TOKENS entry needs allowAppend: true";
    expect(await append(T.plain)).toEqual(denied(message));
    expect(await append(T.plain, { id: "no-such-id" })).toEqual(denied(message));
    expect(await append(T.folder, { id: SECOND })).toEqual(denied(message));
    const writer = tok("writer");
    process.env.REMARKCP_SCOPED_TOKENS = JSON.stringify([{ label: "w", token: writer, notebooks: [ROLL], allowWrites: true }]);
    process.env.REMARKCP_ENABLE_WRITES = "true";
    expect(await append(writer)).toEqual(denied(message));
    expect(info.mock.calls.map((c) => JSON.parse(String(c[0])).outcome)).toEqual(["denied", "denied", "denied", "denied"]);
    unchanged();
  });

  it("M8b: a folder id in notebooks does not widen the token to the documents inside", async () => {
    const wide = tok("wide");
    process.env.REMARKCP_SCOPED_TOKENS = JSON.stringify([{ label: "wide-agent", token: wide, notebooks: [FOLDER], allowAppend: true }]);
    process.env.REMARKCP_APPEND_IDS = `${ROLL},${DOC},${SECOND}`;
    expect(await append(wide, { id: SECOND })).toEqual({ isError: true, body: { error: "not_found" } });
    unchanged();
  });

  it("M8: an out of scope id reads as not found, same as a missing one", async () => {
    const missing = await append(T.append, { id: "no-such-id" });
    expect(missing).toEqual({ isError: true, body: { error: "not_found" } });
    expect(await append(T.append, { id: SECOND })).toEqual(missing);
    expect(await append(T.append, { id: DOC })).toEqual(missing);
    expect(await append(T.other, { id: ROLL })).toEqual(missing);
    unchanged();
  });

  it("M9: an id missing from REMARKCP_APPEND_IDS is forbidden without naming the list", async () => {
    process.env.REMARKCP_APPEND_IDS = DOC;
    const res = await append(T.append);
    expect(res).toEqual(denied("document not enabled for append; its id must be in REMARKCP_APPEND_IDS"));
    expect(JSON.stringify(res)).not.toContain(DOC);
    unchanged();
  });

  it("M10: allowAppend alone grants no ink or write tool", async () => {
    process.env.REMARKCP_ENABLE_WRITES = "true";
    process.env.REMARKCP_STROKE_WRITE_IDS = ROLL;
    const notAllowed = (tool: string) => denied(tool === "restore_document" || tool === "backup_document" || tool.startsWith("write_") || tool === "add_image_page"
      ? "this token is read only; its REMARKCP_SCOPED_TOKENS entry needs allowWrites: true"
      : `this token is scoped; ${tool} needs the master token`);
    const args: Record<string, unknown> = {
      backup_document: { id: ROLL },
      write_page_strokes: { id: ROLL, page: 1, text: "hi" },
      write_page_text: { id: ROLL, page: 1, text: "hi" },
      add_image_page: { id: ROLL, png: PNG, expectedPageCount: 2 },
      restore_document: { backupId: "x" },
      create_folder: { name: "n" },
      upload_document: { title: "t", content: "x", format: "pdf" },
      move_document: { id: ROLL, parent: "" },
    };
    for (const [tool, input] of Object.entries(args)) expect(await call(T.append, tool, input)).toEqual(notAllowed(tool));
    unchanged();
  });

  it("M11: allowWrites and allowAppend are independent: write needs the stroke list, append needs the append list", async () => {
    process.env.REMARKCP_ENABLE_WRITES = "true";
    process.env.REMARKCP_STROKE_WRITE_IDS = DOC;
    expect(await call(T.both, "backup_document", { id: ROLL })).toEqual(denied("document not enabled for stroke writes; its id must be in REMARKCP_STROKE_WRITE_IDS"));
    expect((await append(T.both)).isError).toBe(false);
  });

  it("M12: no token is 401", async () => {
    const res = await POST(new Request("http://localhost/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
    expect(res.status).toBe(401);
  });
});

describe("status", () => {
  it("M13: an append token is not read only and says it can append; others do not mention it", async () => {
    expect(await call(T.append, "status")).toEqual({
      isError: false,
      body: { name: "remarkcp", version: "0.1.0", readOnly: false, tokenLabel: "append-agent", scope: { notebooks: [ROLL], folders: [] }, canAppend: true },
    });
    expect((await call(T.plain, "status")).body).toEqual({ name: "remarkcp", version: "0.1.0", readOnly: true, tokenLabel: "plain-agent", scope: { notebooks: [ROLL], folders: [] } });
    process.env.REMARKCP_APPEND_IDS = DOC;
    expect((await call(T.append, "status")).body).toMatchObject({ readOnly: true, canAppend: false });
  });

  it("M14: master status says when append is on", async () => {
    expect((await call(MASTER, "status")).body).toMatchObject({ appendEnabled: true });
    delete process.env.REMARKCP_APPEND_IDS;
    expect((await call(MASTER, "status")).body).not.toHaveProperty("appendEnabled");
  });

  it("M15: a bad append entry fails closed for scoped tokens and master keeps working", async () => {
    process.env.REMARKCP_SCOPED_TOKENS = JSON.stringify([{ label: "bad", token: T.append, notebooks: [ROLL, DOC], allowAppend: true }]);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await POST(new Request("http://localhost/mcp", { method: "POST", headers: { authorization: `Bearer ${T.append}`, "content-type": "application/json" }, body: "{}" }));
    expect(res.status).toBe(401);
    expect((await call(MASTER, "status")).body).toMatchObject({ scopedTokensConfig: "invalid: entry 1 (bad) allowAppend needs exactly one notebook id and no folders" });
  });
});

describe("appendNotebooks: read DOC, append to ROLL", () => {
  const one = tok("one");
  const entry = { label: "remarkcp-asf", token: one, notebooks: [DOC, ROLL], appendNotebooks: [ROLL] };
  beforeEach(() => {
    process.env.REMARKCP_SCOPED_TOKENS = JSON.stringify([entry]);
  });

  it("M16: appends to the listed notebook with a clean audit line, refused on the read only one and on any other id", async () => {
    expect((await append(one)).body).toMatchObject({ pageCountAfter: 3, verified: true });
    const line = JSON.parse(String(info.mock.calls[0][0]));
    expect(line).toEqual({ event: "mcp_tool", tokenLabel: "remarkcp-asf", tool: "append_pdf_page", outcome: "ok", latencyMs: expect.any(Number) });
    expect(JSON.stringify(line)).not.toContain(one);
    const missing = { isError: true, body: { error: "not_found" } };
    expect(await append(one, { id: DOC })).toEqual(missing);
    expect(await append(one, { id: SECOND })).toEqual(missing);
    expect(await append(one, { id: "no-such-id" })).toEqual(missing);
    expect(cloud.puts().length).toBeGreaterThan(0);
  });

  it("M17: forbidden when the listed notebook is missing from REMARKCP_APPEND_IDS", async () => {
    process.env.REMARKCP_APPEND_IDS = DOC;
    expect(await append(one)).toEqual(denied("document not enabled for append; its id must be in REMARKCP_APPEND_IDS"));
    unchanged();
  });

  it("M18: reads both notebooks, but ink and master only tools are refused", async () => {
    process.env.REMARKCP_ENABLE_WRITES = "true";
    process.env.REMARKCP_STROKE_WRITE_IDS = `${DOC},${ROLL}`;
    expect((await call(one, "read_document", { id: DOC })).isError).toBe(false);
    expect((await call(one, "read_document", { id: ROLL })).isError).toBe(false);
    const readOnly = denied("this token is read only; its REMARKCP_SCOPED_TOKENS entry needs allowWrites: true");
    expect(await call(one, "write_page_strokes", { id: DOC, page: 1, text: "hi" })).toEqual(readOnly);
    expect(await call(one, "add_image_page", { id: ROLL, png: PNG, expectedPageCount: 2 })).toEqual(readOnly);
    expect(await call(one, "create_folder", { name: "n" })).toEqual(denied("this token is scoped; create_folder needs the master token"));
    expect(await call(one, "move_document", { id: DOC, parent: "" })).toEqual(denied("this token is scoped; move_document needs the master token"));
  });

  it("M19: status shows canAppend only while a listed id is in REMARKCP_APPEND_IDS", async () => {
    expect((await call(one, "status")).body).toEqual({
      name: "remarkcp",
      version: "0.1.0",
      readOnly: false,
      tokenLabel: "remarkcp-asf",
      scope: { notebooks: [DOC, ROLL], folders: [] },
      canAppend: true,
    });
    process.env.REMARKCP_APPEND_IDS = DOC;
    expect((await call(one, "status")).body).toMatchObject({ readOnly: true, canAppend: false });
  });

  it("M20: the same token from its own env var works the same", async () => {
    delete process.env.REMARKCP_SCOPED_TOKENS;
    process.env.REMARKCP_SCOPED_TOKEN_ONE = JSON.stringify(entry);
    expect((await append(one)).isError).toBe(false);
    expect(await append(one, { id: DOC })).toEqual({ isError: true, body: { error: "not_found" } });
  });
});
