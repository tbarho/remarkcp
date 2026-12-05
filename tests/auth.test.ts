import { afterEach, describe, expect, it } from "vitest";
import { authorize } from "@/lib/auth";

const saved = process.env.REMARKCP_AUTH_SECRET;

afterEach(() => {
  process.env.REMARKCP_AUTH_SECRET = saved;
});

function req(authorization?: string): Request {
  return new Request("http://localhost/", {
    headers: authorization ? { authorization } : {},
  });
}

describe("authorize", () => {
  it("returns 503 when the secret is unset", () => {
    delete process.env.REMARKCP_AUTH_SECRET;
    expect(authorize(req("Bearer s3cret"))?.status).toBe(503);
  });

  it.each([undefined, "Bearer", "Bearer ", "Basic s3cret", "Bearer wrong"])(
    "returns 401 for %j",
    (header) => {
      process.env.REMARKCP_AUTH_SECRET = "s3cret";
      const res = authorize(req(header));
      expect(res?.status).toBe(401);
      expect(res?.headers.get("www-authenticate")).toBe("Bearer");
    },
  );

  it("accepts the bearer secret, case-insensitive scheme", () => {
    process.env.REMARKCP_AUTH_SECRET = "s3cret";
    expect(authorize(req("Bearer s3cret"))).toBeNull();
    expect(authorize(req("bearer s3cret"))).toBeNull();
  });
});
