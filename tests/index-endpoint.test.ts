import { describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/index/route";

vi.mock("@/lib/remarkable", () => ({
  listDocuments: vi.fn(() => Promise.resolve([])),
  listDocumentFiles: vi.fn(() => Promise.resolve([])),
  getFile: vi.fn(() => Promise.resolve(new Uint8Array())),
  findRmFile: vi.fn(() => undefined),
}));

vi.mock("ai", () => ({
  generateText: vi.fn(() => Promise.resolve({ text: '{"ocr":"test"}' })),
  embedMany: vi.fn(() => Promise.resolve({ embeddings: [[0.1, 0.2]] })),
}));

describe("index endpoint", () => {
  it("returns 401 without bearer token", async () => {
    const oldSecret = process.env.REMARKCP_AUTH_SECRET;
    process.env.REMARKCP_AUTH_SECRET = "test-secret";

    const request = new Request("http://localhost/api/index", {
      method: "POST",
    });

    const response = await POST(request);
    expect(response.status).toBe(401);

    if (oldSecret !== undefined) {
      process.env.REMARKCP_AUTH_SECRET = oldSecret;
    } else {
      delete process.env.REMARKCP_AUTH_SECRET;
    }
  });

  it("returns 503 when REMARKCP_AUTH_SECRET is not set", async () => {
    const oldSecret = process.env.REMARKCP_AUTH_SECRET;
    delete process.env.REMARKCP_AUTH_SECRET;

    const request = new Request("http://localhost/api/index", {
      method: "POST",
      headers: {
        Authorization: "Bearer test",
      },
    });

    const response = await POST(request);
    expect(response.status).toBe(503);

    if (oldSecret) process.env.REMARKCP_AUTH_SECRET = oldSecret;
  });
});
