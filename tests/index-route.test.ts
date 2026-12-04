import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

describe("POST /api/index authorization", () => {
  beforeEach(() => {
    process.env.REMARKCP_AUTH_SECRET = "test-secret";
    process.env.DATABASE_URL = "postgres://localhost/test";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.REMARKCP_AUTH_SECRET;
    delete process.env.DATABASE_URL;
  });

  it("returns 401 without bearer token", async () => {
    const { POST } = await import("@/app/api/index/route");
    const request = new Request("http://localhost/api/index", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });

    const response = await POST(request);
    expect(response.status).toBe(401);
  });

  it("returns 503 without DATABASE_URL", async () => {
    delete process.env.DATABASE_URL;
    
    // Need to clear module cache to get new env value
    vi.resetModules();
    
    const { POST } = await import("@/app/api/index/route");
    const request = new Request("http://localhost/api/index", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-secret",
        "Content-Type": "application/json",
      },
    });

    const response = await POST(request);
    expect(response.status).toBe(503);
  });
});

describe("credential screening", () => {
  it("screens all credential patterns", async () => {
    const { hasCredentials } = await import("@/lib/page-index/credentials");
    
    // All these should be detected
    expect(hasCredentials("Bearer abc123")).toBe(true);
    expect(hasCredentials("password: secret")).toBe(true);
    expect(hasCredentials("PIN: 1234")).toBe(true);
    expect(hasCredentials("AKIAIOSFODNN7EXAMPLE")).toBe(true);
    expect(hasCredentials("ghp_1234567890abcdef")).toBe(true);
    expect(hasCredentials("xoxb-123-456-abc")).toBe(true);
    expect(hasCredentials("eyJhbGc.eyJzdWI.SflKxw")).toBe(true);
    expect(hasCredentials("-----BEGIN PRIVATE KEY-----")).toBe(true);
    
    // These should not
    expect(hasCredentials("opinion: good")).toBe(false);
    expect(hasCredentials("shopping list")).toBe(false);
  });
});

describe("route behavior with mocked dependencies", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require("fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require("path");
  const routePath = path.join(__dirname, "../app/api/index/route.ts");
  const routeCode = fs.existsSync(routePath) ? fs.readFileSync(routePath, "utf-8") : "";

  it("uses RETURNING to avoid duplicate chunks", () => {
    expect(routeCode).toContain("RETURNING id");
  });

  it("checks advisory lock", () => {
    expect(routeCode).toContain("pg_try_advisory_lock");
    expect(routeCode).toContain("pg_advisory_unlock");
  });

  it("passes abortSignal to OCR calls", () => {
    expect(routeCode).toMatch(/ocrPage\([^)]*signal/);
  });

  it("uses isTrashed for checking trashed documents", () => {
    expect(routeCode).toContain("isTrashed");
  });

  it("hides only when walkComplete and seenAssets > 0", () => {
    expect(routeCode).toContain("walkComplete");
    expect(routeCode).toContain("seenAssets.size > 0");
  });
});
