import { GatewayAuthenticationError, GatewayInvalidRequestError } from "@ai-sdk/gateway";
import { NoObjectGeneratedError, RetryError } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelRejected, ocrPage } from "@/lib/page-index/models";

// Drives the real ai + @ai-sdk/gateway stack against a stubbed fetch, so the
// errors classified here are the ones production throws.
type Reply = { status: number; body: unknown };

const gatewayError = (status: number, type: string): Reply => ({
  status,
  body: { error: { message: "rejected", type } },
});

async function ocrError(...replies: Reply[]): Promise<unknown> {
  const fetch = vi.fn(async () => {
    const { status, body } = replies.shift()!;
    return Response.json(body, { status });
  });
  vi.stubGlobal("fetch", fetch);
  const result = ocrPage(new Uint8Array([1])).catch((err: unknown) => err);
  await vi.runAllTimersAsync();
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("AI_GATEWAY_API_KEY", "test-key");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("modelRejected on errors from the gateway", () => {
  it.each([
    ["invalid request 400", [gatewayError(400, "invalid_request_error")], "GatewayInvalidRequestError"],
    ["invalid request 422", [gatewayError(422, "invalid_request_error")], "GatewayInvalidRequestError"],
    ["unparseable 400 body", [{ status: 400, body: { message: "content blocked" } }], "GatewayResponseError"],
    ["503 then 400", [gatewayError(503, "internal_server_error"), gatewayError(400, "invalid_request_error")], "AI_RetryError"],
  ])("counts %s", async (_name, replies, errorName) => {
    const err = await ocrError(...replies);
    expect((err as Error).name).toBe(errorName);
    expect(modelRejected(err)).toBe(true);
  });

  it.each([
    ["auth 401", [gatewayError(401, "authentication_error")], "GatewayAuthenticationError"],
    ["quota 402", [gatewayError(402, "insufficient_funds")], "GatewayInternalServerError"],
    ["forbidden 403", [gatewayError(403, "forbidden")], "GatewayForbiddenError"],
    ["policy 403", [gatewayError(403, "access_policy_denied")], "GatewayAccessPolicyDeniedError"],
    ["model not found 404", [gatewayError(404, "model_not_found")], "GatewayModelNotFoundError"],
    ["failed dependency 424", [gatewayError(424, "failed_dependency")], "GatewayFailedDependencyError"],
    ["rate limit 429", [gatewayError(429, "rate_limit_exceeded"), gatewayError(429, "rate_limit_exceeded")], "AI_RetryError"],
    ["5xx twice", [gatewayError(500, "internal_server_error"), gatewayError(503, "internal_server_error")], "AI_RetryError"],
    ["unparseable 500 body", [{ status: 500, body: "oops" }, { status: 500, body: "oops" }], "AI_RetryError"],
    ["unparseable 401 body", [{ status: 401, body: "denied" }], "GatewayResponseError"],
  ])("does not count %s", async (_name, replies, errorName) => {
    const err = await ocrError(...replies);
    expect((err as Error).name).toBe(errorName);
    expect(modelRejected(err)).toBe(false);
  });
});

describe("modelRejected on other errors", () => {
  it("decides on the last error of a retry", () => {
    const errors = [new GatewayInvalidRequestError({ statusCode: 400 }), new GatewayAuthenticationError()];
    expect(modelRejected(new RetryError({ message: "failed", reason: "errorNotRetryable", errors }))).toBe(false);
  });

  it("counts output that fails the schema", () => {
    const err = new NoObjectGeneratedError({ message: "schema", response: {} as never, usage: {} as never, finishReason: "stop" });
    expect(modelRejected(err)).toBe(true);
  });

  it.each([new Error("network"), new DOMException("timed out", "TimeoutError"), "boom", null])(
    "does not count %s",
    (err) => {
      expect(modelRejected(err)).toBe(false);
    },
  );
});
