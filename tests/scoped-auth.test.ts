import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authenticate, resetAuthLog } from "@/lib/auth";

const MASTER = "master-secret";
const TOKEN = "scoped-token-0123456789abcdef-0123456789";
const OTHER = "scoped-token-other-0123456789abcdef-01";

beforeEach(() => {
  resetAuthLog();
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
      scope: { notebooks: ["nb1"], folders: ["f1"], allowWrites: true, allowAppend: false },
    });
    expect(authenticate(req(`Bearer ${OTHER}`))).toEqual({
      label: "agent-c",
      scope: { notebooks: ["nb1"], folders: [], allowWrites: false, allowAppend: false },
    });
  });

  const bad: [string, string, string][] = [
    ["not JSON", "{nope", "not valid JSON"],
    ["not an array", "{}", "not a JSON array"],
    ["entry not an object", "[1]", "entry 1 is not an object"],
    ["null entry", "[null]", "entry 1 is not an object"],
    ["odd unknown key", JSON.stringify([entry({ "a b!": 1 })]), "entry 1 (agent-b) has an unknown key"],
    ["a token in the label is never echoed", JSON.stringify([entry({ label: `${TOKEN}-x` })]), "entry 1 invalid label: needs 1 to 40 letters, digits, _ or -"],
    ["missing label", JSON.stringify([entry(), { token: OTHER, notebooks: ["n"] }]), "entry 2 missing label: needs 1 to 40 letters, digits, _ or -"],
    ["missing token", JSON.stringify([{ label: "a", notebooks: ["n"] }]), "entry 1 (a) missing token: needs at least 32 characters"],
    ["empty label", JSON.stringify([entry({ label: "" })]), "entry 1 invalid label: needs 1 to 40 letters, digits, _ or -"],
    ["bad label chars", JSON.stringify([entry({ label: "a b" })]), "entry 1 invalid label: needs 1 to 40 letters, digits, _ or -"],
    ["short token", JSON.stringify([entry({ token: "short" })]), "entry 1 (agent-b) invalid token: needs at least 32 characters"],
    ["non-string ids", JSON.stringify([entry({ notebooks: [1] })]), "entry 1 (agent-b) invalid notebooks: needs an array of id strings"],
    ["folders not array", JSON.stringify([entry({ folders: "f1" })]), "entry 1 (agent-b) invalid folders: needs an array of id strings"],
    ["allowWrites not boolean", JSON.stringify([entry({ allowWrites: "yes" })]), "entry 1 (agent-b) invalid allowWrites: needs true or false"],
    ["allowAppend not boolean", JSON.stringify([entry({ allowAppend: 1 })]), "entry 1 (agent-b) invalid allowAppend: needs true or false"],
    ["allowAppend with two notebooks", JSON.stringify([entry({ allowAppend: true, notebooks: ["a", "b"] })]), "entry 1 (agent-b) allowAppend needs exactly one notebook id and no folders"],
    ["allowAppend with a folder", JSON.stringify([entry({ allowAppend: true, folders: ["f"] })]), "entry 1 (agent-b) allowAppend needs exactly one notebook id and no folders"],
    ["allowAppend with only a folder", JSON.stringify([entry({ allowAppend: true, notebooks: [], folders: ["f"] })]), "entry 1 (agent-b) allowAppend needs exactly one notebook id and no folders"],
    ["unknown key", JSON.stringify([entry({ extra: 1 })]), "entry 1 (agent-b) has an unknown key \"extra\""],
    ["empty scope", JSON.stringify([entry({ notebooks: [] })]), "entry 1 (agent-b) needs a notebook or folder id"],
    ["duplicate label", JSON.stringify([entry(), entry({ token: OTHER })]), "entry 2 (agent-b) repeats the label of entry 1"],
    ["reserved label", JSON.stringify([entry({ label: "master" })]), "entry 1 (master) uses the reserved label master"],
    ["duplicate token", JSON.stringify([entry(), entry({ label: "agent-c" })]), "entry 2 (agent-c) token repeats entry 1"],
  ];

  it.each(bad)("ignores every scoped token and keeps master, with the problem in its config hint: %s", async (_name, raw, message) => {
    process.env.REMARKCP_SCOPED_TOKENS = raw;
    expect(authenticate(req(`Bearer ${MASTER}`))).toEqual({ label: "master", configError: `invalid: ${message}` });
    for (const token of [TOKEN, OTHER, "wrong"]) {
      const res = authenticate(req(`Bearer ${token}`)) as Response;
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
      expect(await res.text()).toBe("Unauthorized");
    }
  });

  it("allowAppend is accepted for one notebook and independent of allowWrites", () => {
    config(entry({ allowAppend: true }), entry({ label: "agent-c", token: OTHER, allowAppend: false, folders: ["f1"], notebooks: [] }));
    expect(authenticate(req(`Bearer ${TOKEN}`))).toEqual({
      label: "agent-b",
      scope: { notebooks: ["nb1"], folders: [], allowWrites: false, allowAppend: true },
    });
    expect(authenticate(req(`Bearer ${OTHER}`))).toMatchObject({ scope: { allowAppend: false } });
  });

  it("logs the detail once per instance and never a token value", () => {
    config(entry({ label: `${TOKEN}-x` }));
    for (const token of [MASTER, TOKEN, "wrong", MASTER]) authenticate(req(`Bearer ${token}`));
    expect(console.error).toHaveBeenCalledTimes(1);
    const logged = String(vi.mocked(console.error).mock.calls[0][0]);
    expect(logged).toBe("REMARKCP_SCOPED_TOKENS invalid: entry 1 invalid label: needs 1 to 40 letters, digits, _ or -");
    for (const secret of [MASTER, TOKEN, OTHER]) expect(logged).not.toContain(secret);
  });

  it("a scoped token equal to the master secret is rejected without printing it", () => {
    process.env.REMARKCP_AUTH_SECRET = TOKEN;
    config(entry());
    expect(authenticate(req(`Bearer ${TOKEN}`))).toEqual({
      label: "master",
      configError: "invalid: entry 1 (agent-b) token equals REMARKCP_AUTH_SECRET",
    });
    expect(String(vi.mocked(console.error).mock.calls[0][0])).not.toContain(TOKEN);
  });

  it("a valid config logs nothing", () => {
    config(entry());
    authenticate(req(`Bearer ${TOKEN}`));
    expect(console.error).not.toHaveBeenCalled();
  });
});
