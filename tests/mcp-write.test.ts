import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/mcp/route";
import { toolError, toolResult } from "@/app/mcp/results";
import { RemarkableError, resetRemarkableClient } from "@/lib/remarkable";
import { MAX_UPLOAD_BYTES } from "@/lib/remarkable/write";
import { ROOT_PUT_URL, fakeCloud } from "./fake-cloud";

const SECRET = "test-secret";
const FOLDER = "10000000-0000-0000-0000-000000000000";
const DOC = "30000000-0000-0000-0000-000000000000";
const WRITE_TOOLS = ["create_folder", "move_document", "upload_document"];

beforeEach(() => {
  process.env.REMARKCP_AUTH_SECRET = SECRET;
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  process.env.REMARKCP_ENABLE_WRITES = "true";
});

afterEach(() => {
  delete process.env.REMARKCP_ENABLE_WRITES;
  delete process.env.REMARKABLE_TOKEN;
  resetRemarkableClient();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let rpcId = 0;

async function rpc(method: string, params: unknown): Promise<Record<string, unknown>> {
  const res = await POST(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${SECRET}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    }),
  );
  expect(res.status).toBe(200);
  const text = (await res.text()).trim();
  const line = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
  return JSON.parse(line) as Record<string, unknown>;
}

async function toolNames(): Promise<{ name: string; annotations?: Record<string, boolean> }[]> {
  const body = await rpc("tools/list", {});
  return (body.result as { tools: { name: string; annotations?: Record<string, boolean> }[] }).tools;
}

async function callTool(name: string, args: unknown) {
  const body = await rpc("tools/call", { name, arguments: args });
  const result = body.result as { content: { text: string }[]; isError?: boolean };
  return { isError: result.isError ?? false, text: result.content[0].text };
}

function seeded() {
  return fakeCloud([
    { id: FOLDER, meta: { visibleName: "Work", type: "CollectionType", parent: "" } },
    { id: DOC, meta: { visibleName: "Report", type: "DocumentType", parent: "" } },
  ]);
}

describe("write tools flag", () => {
  it("hides write tools and reports writesEnabled false when the flag is off", async () => {
    const fetchMock = vi.fn(async () => new Response("user-token"));
    vi.stubGlobal("fetch", fetchMock);
    for (const value of [undefined, "false", "1", "TRUE"]) {
      if (value === undefined) delete process.env.REMARKCP_ENABLE_WRITES;
      else process.env.REMARKCP_ENABLE_WRITES = value;
      const names = (await toolNames()).map((tool) => tool.name);
      for (const tool of WRITE_TOOLS) expect(names).not.toContain(tool);
      expect(names).toContain("status");

      const body = await rpc("tools/call", { name: "create_folder", arguments: { name: "X" } });
      expect(body.result).toBeUndefined();
      expect(body.error).toMatchObject({ message: expect.stringContaining("create_folder") });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    const status = JSON.parse((await callTool("status", {})).text);
    expect(status).toMatchObject({ readOnly: true, writesEnabled: false });
  });

  it("registers write tools and reports writesEnabled true when the flag is on", async () => {
    const tools = await toolNames();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    for (const tool of WRITE_TOOLS) {
      expect(byName[tool].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
    vi.stubGlobal("fetch", vi.fn(async () => new Response("user-token")));
    const status = JSON.parse((await callTool("status", {})).text);
    expect(status).toMatchObject({ readOnly: false, writesEnabled: true });
  });
});

describe("write tools through the route", () => {
  it("create_folder trims the name and returns the new id", async () => {
    const cloud = seeded();
    const call = await callTool("create_folder", { name: "  Projects  ", parent: FOLDER });
    expect(call.isError).toBe(false);
    const { id } = JSON.parse(call.text) as { id: string };
    expect(JSON.parse(cloud.file(id, `${id}.metadata`).toString())).toMatchObject({
      visibleName: "Projects",
      parent: FOLDER,
    });
  });

  it.each([
    ["blank", "   "],
    ["over 200 characters", "x".repeat(201)],
  ])("create_folder rejects a %s name before any cloud call", async (_label, name) => {
    const cloud = seeded();
    const call = await callTool("create_folder", { name });
    expect(call.isError).toBe(true);
    expect(cloud.requests).toEqual([]);
  });

  it("create_folder reports an invalid parent", async () => {
    const cloud = seeded();
    const call = await callTool("create_folder", { name: "X", parent: DOC });
    expect(call).toEqual({
      isError: true,
      text: JSON.stringify({ error: "invalid_input", message: "parent is not a folder" }),
    });
    expect(cloud.puts()).toEqual([]);
  });

  it("upload_document renders markdown into a new document", async () => {
    const cloud = seeded();
    const call = await callTool("upload_document", {
      title: "Notes",
      format: "markdown",
      content: "# Hello",
    });
    const { id } = JSON.parse(call.text) as { id: string };
    expect(cloud.file(id, `${id}.pdf`).subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("upload_document rejects base64 content far above the cap at the schema", async () => {
    const cloud = seeded();
    const call = await callTool("upload_document", {
      title: "Big",
      format: "pdf",
      content: "A".repeat(Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 1024 * 1024 + 4),
    });
    expect(call.isError).toBe(true);
    expect(cloud.requests).toEqual([]);
  });

  it("move_document renames and rejects trash", async () => {
    const cloud = seeded();
    const ok = await callTool("move_document", { id: DOC, newName: " Final ", parent: FOLDER });
    expect(JSON.parse(ok.text)).toEqual({ id: DOC });
    expect(JSON.parse(cloud.file(DOC, `${DOC}.metadata`).toString())).toMatchObject({
      visibleName: "Final",
      type: "DocumentType",
      parent: FOLDER,
      version: 1,
      metadatamodified: true,
    });

    const puts = cloud.requests.filter((r) => r.url === ROOT_PUT_URL).length;
    const trash = await callTool("move_document", { id: DOC, parent: "trash" });
    expect(trash).toEqual({
      isError: true,
      text: JSON.stringify({ error: "invalid_input", message: "parent cannot be trash" }),
    });
    expect(cloud.requests.filter((r) => r.url === ROOT_PUT_URL)).toHaveLength(puts);
  });
});

describe("tool results", () => {
  it("maps unknown errors to unavailable and keeps short codes", () => {
    expect(toolError(new Error("secret detail"))).toEqual({
      content: [{ type: "text", text: JSON.stringify({ error: "unavailable" }) }],
      isError: true,
    });
    expect(toolError(new RemarkableError("not_found")).content[0].text).toBe(
      JSON.stringify({ error: "not_found" }),
    );
    expect(toolResult({ id: "x" })).toEqual({
      content: [{ type: "text", text: JSON.stringify({ id: "x" }) }],
    });
  });
});
