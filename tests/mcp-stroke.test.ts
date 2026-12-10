import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/mcp/route";
import { resetRemarkableClient } from "@/lib/remarkable";
import { fakeCloud } from "./fake-cloud";
import { resetBlob } from "./fake-blob";
import { DOC, OTHER, notebook } from "./device-page";

vi.mock("@vercel/blob", () => import("./fake-blob"));

const SECRET = "test-secret";
const STROKE_TOOLS = ["backup_document", "write_page_strokes", "write_page_text", "restore_document"];
const WRITE_TOOLS = ["create_folder", "move_document", "upload_document"];

beforeEach(() => {
  process.env.REMARKCP_AUTH_SECRET = SECRET;
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  process.env.REMARKCP_ENABLE_WRITES = "true";
  process.env.REMARKCP_STROKE_WRITE_IDS = DOC;
  process.env.BLOB_STORE_ID = "fixture-store";
  resetBlob();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  for (const key of ["REMARKCP_ENABLE_WRITES", "REMARKCP_STROKE_WRITE_IDS", "REMARKABLE_TOKEN", "BLOB_STORE_ID"]) {
    delete process.env[key];
  }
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
  const text = (await res.text()).trim();
  const line = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
  return JSON.parse(line) as Record<string, unknown>;
}

async function toolNames(): Promise<string[]> {
  const body = await rpc("tools/list", {});
  return (body.result as { tools: { name: string }[] }).tools.map((t) => t.name);
}

async function callTool(name: string, args: unknown) {
  const body = await rpc("tools/call", { name, arguments: args });
  const result = body.result as { content: { text: string }[]; isError?: boolean } | undefined;
  return { isError: result?.isError ?? false, text: result?.content[0].text ?? JSON.stringify(body.error), raw: body };
}

describe("stroke tools registration", () => {
  it("M1: needs the write flag and at least one id", async () => {
    for (const ids of [undefined, "", " , ,", "   "]) {
      if (ids === undefined) delete process.env.REMARKCP_STROKE_WRITE_IDS;
      else process.env.REMARKCP_STROKE_WRITE_IDS = ids;
      const names = await toolNames();
      for (const tool of STROKE_TOOLS) expect(names).not.toContain(tool);
      for (const tool of WRITE_TOOLS) expect(names).toContain(tool);
    }
    process.env.REMARKCP_STROKE_WRITE_IDS = DOC;
    const names = await toolNames();
    for (const tool of [...STROKE_TOOLS, ...WRITE_TOOLS]) expect(names).toContain(tool);
    process.env.REMARKCP_ENABLE_WRITES = "false";
    const off = await toolNames();
    for (const tool of STROKE_TOOLS) expect(off).not.toContain(tool);
  });

  it("M2: input validation errors never reach the cloud", async () => {
    const cloud = fakeCloud([notebook()]);
    const ok = { id: DOC, page: 1, text: "HI" };
    for (const bad of [
      { ...ok, expectedPageHash: "xyz" },
      { ...ok, region: { x: 0, y: 0, width: -1, height: 10 } },
      { ...ok, region: { x: 0, y: 0, width: 10 } },
      { ...ok, page: 0 },
      { ...ok, layer: "other" },
      { ...ok, text: "x".repeat(61) },
    ]) {
      expect((await callTool("write_page_strokes", bad)).isError).toBe(true);
    }
    for (const bad of [
      { id: DOC, page: 1, text: "" },
      { id: DOC, page: 1, text: "x".repeat(1001) },
      { id: DOC, page: 0, text: "HI" },
      { id: DOC, page: 1, text: "HI", expectedPageHash: "xyz" },
      { id: DOC, page: 1, text: "HI", region: { x: 0, y: 0, width: 0, height: 10 } },
    ]) {
      expect((await callTool("write_page_text", bad)).isError).toBe(true);
    }
    expect(cloud.requests).toEqual([]);
  });

  it("M3: errors are short and never carry the env ids", async () => {
    process.env.REMARKCP_STROKE_WRITE_IDS = `${DOC},secret-a,secret-b`;
    const cloud = fakeCloud([notebook(), { id: OTHER, meta: { type: "DocumentType" } }]);
    const refused = await callTool("backup_document", { id: OTHER });
    expect(refused).toMatchObject({ isError: true, text: JSON.stringify({ error: "invalid_input", message: "document not enabled for stroke writes" }) });
    const bad = await callTool("restore_document", { backupId: "nope" });
    expect(bad.text).toBe(JSON.stringify({ error: "invalid_input", message: "invalid backupId" }));
    const ok = await callTool("backup_document", { id: DOC });
    expect(ok.isError).toBe(false);
    for (const r of [refused, bad, ok]) expect(r.text).not.toContain("secret-");
    expect(cloud.puts()).toHaveLength(0);
  });

  it("M4: backup, write and restore over JSON-RPC", async () => {
    const cloud = fakeCloud([notebook()]);
    const lineBefore = cloud.root()[0].hash;
    const backup = await callTool("backup_document", { id: DOC });
    const { backupId, pages } = JSON.parse(backup.text);
    expect(pages[0]).toMatchObject({ page: 1, strokes: 1 });
    const wrote = JSON.parse((await callTool("write_page_strokes", { id: DOC, page: 1, text: "Hi there.", expectedPageHash: pages[0].rmHash })).text);
    expect(wrote).toMatchObject({ verified: true, restored: false, attempts: 1, originalStrokes: 1, layer: "existing" });
    expect(wrote.nonWhiteAfter).toBeGreaterThan(wrote.nonWhiteBefore);
    expect(cloud.root()[0].hash).not.toBe(lineBefore);
    const restored = JSON.parse((await callTool("restore_document", { backupId })).text);
    expect(restored).toMatchObject({ restored: true, docId: DOC });
    expect(cloud.root()[0].hash).toBe(lineBefore);
  });

  it("M5: write_page_text over JSON-RPC, and its refusals map to short errors", async () => {
    const cloud = fakeCloud([notebook()]);
    const { pages } = JSON.parse((await callTool("backup_document", { id: DOC })).text);
    const wrote = JSON.parse((await callTool("write_page_text", { id: DOC, page: 1, text: "Hi\nthere", expectedPageHash: pages[0].rmHash })).text);
    expect(wrote).toMatchObject({ verified: true, restored: false, chars: 8, paragraphs: 2, pos: { x: -468, y: 234, width: 936 } });
    expect(wrote.nonWhiteAfter).toBeGreaterThan(wrote.nonWhiteBefore);
    const again = await callTool("write_page_text", { id: DOC, page: 1, text: "More" });
    expect(again).toMatchObject({ isError: true });
    expect(again.text).toContain("page already has typed text");
    const bad = await callTool("write_page_text", { id: DOC, page: 1, text: "caf\u00e9" });
    expect(bad.text).toBe(JSON.stringify({ error: "invalid_input", message: "unsupported character at position 3" }));
    expect(cloud.root()).toHaveLength(1);
  });
});
