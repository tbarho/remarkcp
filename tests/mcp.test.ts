import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/mcp/route";
import { resetRemarkableClient } from "@/lib/remarkable";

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
    const tools = (listBody.result as { tools: { name: string }[] }).tools;
    expect(tools.map((tool) => tool.name)).toContain("status");
  });

  it("calls status without exposing the reMarkable token", async () => {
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
      remarkableTokenConfigured: true,
      remarkableConnected: true,
      remarkableError: null,
    });
    expect(JSON.stringify(payload)).not.toContain("must-not-appear");
    expect(JSON.stringify(payload)).not.toContain("fixture-user-token");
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
