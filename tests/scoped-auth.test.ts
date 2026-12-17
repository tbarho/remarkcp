import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authenticate } from "@/lib/auth";

const MASTER = "master-secret";
const TOKEN = "scoped-token-0123456789abcdef-0123456789";
const OTHER = "scoped-token-other-0123456789abcdef-01";

beforeEach(() => {
  process.env.REMARKCP_AUTH_SECRET = MASTER;
  delete process.env.REMARKCP_SCOPED_TOKENS;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.REMARKCP_SCOPED_TOKENS;
  vi.restoreAllMocks();
});

const req = (authorization?: string) =>
  new Request("http://localhost/mcp", { headers: authorization ? { authorization } : {} });
const entry = (over: Record<string, unknown> = {}) => ({
  label: "agent-b",
  token: TOKEN,
  notebooks: ["nb1"],
  ...over,
});
const config = (...entries: unknown[]) => {
  process.env.REMARKCP_SCOPED_TOKENS = JSON.stringify(entries);
};

describe("authenticate", () => {
  it("503 when the master secret is unset, even with scoped tokens", () => {
    delete process.env.REMARKCP_AUTH_SECRET;
    config(entry());
    expect((authenticate(req(`Bearer ${TOKEN}`)) as Response).status).toBe(503);
  });

  it("master only when REMARKCP_SCOPED_TOKENS is unset", () => {
    expect(authenticate(req(`Bearer ${MASTER}`))).toEqual({ label: "master" });
    expect((authenticate(req(`Bearer ${TOKEN}`)) as Response).status).toBe(401);
  });

  it.each([undefined, "Bearer", "Bearer ", "Basic x", `Bearer wrong`])("401 for %j", (header) => {
    config(entry());
    const res = authenticate(req(header)) as Response;
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("master keeps full access and a scoped token gets its scope, without its token value", () => {
    config(entry({ folders: ["f1"], allowWrites: true }), entry({ label: "agent-c", token: OTHER }));
    expect(authenticate(req(`bearer ${MASTER}`))).toEqual({ label: "master" });
    expect(authenticate(req(`Bearer ${TOKEN}`))).toEqual({
      label: "agent-b",
      scope: { notebooks: ["nb1"], folders: ["f1"], allowWrites: true },
    });
    expect(authenticate(req(`Bearer ${OTHER}`))).toEqual({
      label: "agent-c",
      scope: { notebooks: ["nb1"], folders: [], allowWrites: false },
    });
  });

  const bad: [string, string, string][] = [
    ["not JSON", "{nope", "not valid JSON"],
    ["not an array", "{}", "not a JSON array"],
    ["entry not an object", "[1]", "entry 1 is not an object"],
    ["missing label", JSON.stringify([entry(), { token: OTHER, notebooks: ["n"] }]), "entry 2 missing label"],
    ["missing token", JSON.stringify([{ label: "a", notebooks: ["n"] }]), "entry 1 missing token"],
    ["empty label", JSON.stringify([entry({ label: "" })]), "entry 1 invalid label"],
    ["bad label chars", JSON.stringify([entry({ label: "a b" })]), "entry 1 invalid label"],
    ["short token", JSON.stringify([entry({ token: "short" })]), "entry 1 invalid token"],
    ["non-string ids", JSON.stringify([entry({ notebooks: [1] })]), "entry 1 invalid notebooks"],
    ["folders not array", JSON.stringify([entry({ folders: "f1" })]), "entry 1 invalid folders"],
    ["allowWrites not boolean", JSON.stringify([entry({ allowWrites: "yes" })]), "entry 1 invalid allowWrites"],
    ["unknown key", JSON.stringify([entry({ extra: 1 })]), "entry 1 has an unknown key"],
    ["empty scope", JSON.stringify([entry({ notebooks: [] })]), "entry 1 needs a notebook or folder id"],
    ["duplicate label", JSON.stringify([entry(), entry({ token: OTHER })]), "entry 2 has a duplicate label"],
    ["reserved label", JSON.stringify([entry({ label: "master" })]), "entry 1 has a duplicate label"],
    ["duplicate token", JSON.stringify([entry(), entry({ label: "agent-c" })]), "entry 2 has a duplicate token"],
  ];

  it.each(bad)("fails closed for every token: %s", async (_name, raw, message) => {
    process.env.REMARKCP_SCOPED_TOKENS = raw;
    for (const token of [MASTER, TOKEN, OTHER, "wrong"]) {
      const res = authenticate(req(`Bearer ${token}`)) as Response;
      expect(res.status).toBe(503);
      const body = await res.text();
      expect(body).toBe(`REMARKCP_SCOPED_TOKENS invalid: ${message}`);
      for (const secret of [MASTER, TOKEN, OTHER]) expect(body).not.toContain(secret);
      expect(console.error).toHaveBeenLastCalledWith(body);
    }
  });

  it("fails closed when a scoped token equals the master secret, without printing it", async () => {
    process.env.REMARKCP_AUTH_SECRET = TOKEN;
    config(entry());
    const res = authenticate(req(`Bearer ${TOKEN}`)) as Response;
    expect(res.status).toBe(503);
    const body = await res.text();
    expect(body).toBe("REMARKCP_SCOPED_TOKENS invalid: entry 1 has a duplicate token");
    expect(body).not.toContain(TOKEN);
  });
});
