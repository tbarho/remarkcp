import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/mcp/route";
import { resetRemarkableClient } from "@/lib/remarkable";
import { MAX_PNG_BASE64 } from "@/lib/rm/image";
import { fakeCloud } from "./fake-cloud";
import { resetBlob } from "./fake-blob";
import { DOC, OTHER, notebook } from "./device-page";
import { makePng, rect } from "./make-png";

vi.mock("@vercel/blob", () => import("./fake-blob"));

const SECRET = "test-secret";
const PNG = makePng(200, 100, rect(20, 20, 160, 10)).toString("base64");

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

async function tools(): Promise<{ name: string; description: string }[]> {
  return ((await rpc("tools/list", {})).result as { tools: { name: string; description: string }[] }).tools;
}

async function callTool(name: string, args: unknown) {
  const result = (await rpc("tools/call", { name, arguments: args })).result as { content: { text: string }[]; isError?: boolean };
  return { isError: result.isError ?? false, text: result.content[0].text };
}

describe("add_image_page over MCP", () => {
  it("A1: registered only with writes enabled and an allowlist", async () => {
    const tool = (await tools()).find((t) => t.name === "add_image_page")!;
    expect(tool.description).toContain("new last page");
    expect(tool.description).toContain("Never edits existing pages");
    process.env.REMARKCP_STROKE_WRITE_IDS = " , ";
    expect((await tools()).map((t) => t.name)).not.toContain("add_image_page");
    process.env.REMARKCP_STROKE_WRITE_IDS = DOC;
    process.env.REMARKCP_ENABLE_WRITES = "false";
    expect((await tools()).map((t) => t.name)).not.toContain("add_image_page");
  });

  it("A2: input validation errors never reach the cloud", async () => {
    const cloud = fakeCloud([notebook()]);
    for (const bad of [
      { id: DOC, expectedPageCount: 2 },
      { id: DOC, png: "", expectedPageCount: 2 },
      { id: DOC, png: "A".repeat(MAX_PNG_BASE64 + 4), expectedPageCount: 2 },
      { id: "x".repeat(81), png: PNG, expectedPageCount: 2 },
      { id: DOC, png: PNG, expectedPageCount: 1.5 },
      { id: DOC, png: PNG, expectedPageCount: -1 },
      { id: DOC, png: PNG },
    ]) {
      expect((await callTool("add_image_page", bad)).isError).toBe(true);
    }
    const refused = await callTool("add_image_page", { id: OTHER, png: PNG, expectedPageCount: 2 });
    expect(refused.text).toBe(JSON.stringify({ error: "invalid_input", message: "document not enabled for stroke writes" }));
    expect(cloud.requests).toEqual([]);
  });

  it("A3: backup, append with expectedPageCount, restore", async () => {
    const cloud = fakeCloud([notebook()]);
    const lineBefore = cloud.root()[0].hash;
    const { backupId, pages } = JSON.parse((await callTool("backup_document", { id: DOC })).text);
    const added = JSON.parse((await callTool("add_image_page", { id: DOC, png: PNG, expectedPageCount: pages.length })).text);
    expect(added).toMatchObject({ page: 3, pageCountBefore: 2, pageCountAfter: 3, imageWidth: 200, imageHeight: 100, verified: true, restored: false });
    expect(added.strokes).toBeGreaterThan(0);
    const again = await callTool("add_image_page", { id: DOC, png: PNG, expectedPageCount: pages.length });
    expect(again.text).toContain("page count changed");
    expect(JSON.parse((await callTool("restore_document", { backupId })).text)).toMatchObject({ restored: true });
    expect(cloud.root()[0].hash).toBe(lineBefore);
  });
});
