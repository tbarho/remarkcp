import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("ai", () => ({
  generateObject: vi.fn(),
  embedMany: vi.fn(),
}));

const { generateObject, embedMany } = await import("ai");
const { ocrPage, embedText } = await import("@/lib/page-index/models");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ocrPage", () => {
  it("sends the PNG to Gemini Flash with the abort signal and one retry", async () => {
    vi.mocked(generateObject).mockResolvedValue({ object: { ocr: "hello", summary: "s" } } as never);
    const png = new Uint8Array([1, 2, 3]);
    const signal = AbortSignal.timeout(1000);

    expect(await ocrPage(png, signal)).toEqual({ ocr: "hello", summary: "s" });

    const args = vi.mocked(generateObject).mock.calls[0][0] as unknown as {
      model: string;
      abortSignal: AbortSignal;
      maxRetries: number;
      messages: { content: { type: string; image?: Uint8Array }[] }[];
    };
    expect(args.model).toBe("google/gemini-2.5-flash");
    expect(args.abortSignal).toBe(signal);
    expect(args.maxRetries).toBe(1);
    expect(args.messages[0].content[0]).toEqual({ type: "image", image: png });
  });

  it("propagates model errors", async () => {
    vi.mocked(generateObject).mockRejectedValue(new Error("gateway down"));
    await expect(ocrPage(new Uint8Array([1]))).rejects.toThrow("gateway down");
  });
});

describe("embedText", () => {
  it("returns a 1536-dim embedding", async () => {
    const vector = new Array(1536).fill(0.5);
    vi.mocked(embedMany).mockResolvedValue({ embeddings: [vector] } as never);
    expect(await embedText("hi")).toBe(vector);
    expect(vi.mocked(embedMany).mock.calls[0][0]).toMatchObject({
      model: "openai/text-embedding-3-small",
      values: ["hi"],
      maxRetries: 1,
    });
  });

  it("returns null for a wrong-sized or missing embedding", async () => {
    vi.mocked(embedMany).mockResolvedValue({ embeddings: [[1, 2]] } as never);
    expect(await embedText("hi")).toBeNull();
    vi.mocked(embedMany).mockResolvedValue({ embeddings: [] } as never);
    expect(await embedText("hi")).toBeNull();
  });

  it("returns null instead of throwing when the gateway fails", async () => {
    vi.mocked(embedMany).mockRejectedValue(new Error("timeout"));
    expect(await embedText("hi")).toBeNull();
  });
});

describe("transcribePage", () => {
  it("asks for all printed and handwritten text, schema ocr only, and returns the usage", async () => {
    const { transcribePage } = await import("@/lib/page-index/models");
    vi.mocked(generateObject).mockResolvedValue({
      object: { ocr: "hi" },
      usage: { inputTokens: 10, outputTokens: 2 },
    } as never);
    const signal = AbortSignal.timeout(1000);
    expect(await transcribePage(new Uint8Array([1]), signal)).toEqual({
      object: { ocr: "hi" },
      usage: { inputTokens: 10, outputTokens: 2 },
    });
    const args = vi.mocked(generateObject).mock.calls[0][0] as unknown as {
      abortSignal: AbortSignal;
      schema: { safeParse: (v: unknown) => { success: boolean } };
      messages: { content: { type: string; text?: string }[] }[];
    };
    expect(args.abortSignal).toBe(signal);
    expect(args.messages[0].content[1].text).toContain(
      "transcribe all text on the page, printed and handwritten, verbatim",
    );
    expect(args.schema.safeParse({ ocr: "x" }).success).toBe(true);
    expect(args.schema.safeParse({ summary: "x" }).success).toBe(false);
  });
});
