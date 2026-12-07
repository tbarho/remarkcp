import { GatewayInvalidRequestError, GatewayResponseError } from "@ai-sdk/gateway";
import { NoObjectGeneratedError, RetryError, embedMany, generateObject } from "ai";
import { z } from "zod";

const ocrSchema = z.object({
  ocr: z.string(),
  summary: z.string().optional(),
});

const transcribeSchema = z.object({ ocr: z.string() });

export type OcrUsage = { inputTokens?: number; outputTokens?: number };

export async function ocrPage(
  pngBytes: Uint8Array,
  abortSignal?: AbortSignal,
): Promise<{ ocr: string; summary?: string }> {
  return (
    await vision(
      pngBytes,
      ocrSchema,
      "Return ocr (verbatim handwriting transcription) and summary (one index line plus a short layout description when the page is a sketch/diagram).",
      abortSignal,
    )
  ).object;
}

// PDF pages: printed and handwritten text, no summary.
export async function transcribePage(
  pngBytes: Uint8Array,
  abortSignal?: AbortSignal,
): Promise<{ object: { ocr: string }; usage?: OcrUsage }> {
  return vision(
    pngBytes,
    transcribeSchema,
    "Return ocr: transcribe all text on the page, printed and handwritten, verbatim.",
    abortSignal,
  );
}

async function vision(
  pngBytes: Uint8Array,
  schema: z.ZodType<{ ocr: string; summary?: string }>,
  prompt: string,
  abortSignal?: AbortSignal,
): Promise<{ object: { ocr: string; summary?: string }; usage?: OcrUsage }> {
  const result = await generateObject({
    model: "google/gemini-2.5-flash",
    schema,
    abortSignal,
    maxRetries: 1,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", image: pngBytes },
          { type: "text", text: prompt },
        ],
      },
    ],
  });
  return { object: result.object, usage: result.usage };
}

// Errors that repeat for the same page: unusable output, or the gateway
// rejecting the request (400/422). Auth, quota, rate limit, model-name, 5xx
// and timeouts are not about the page and never count.
export function modelRejected(err: unknown): boolean {
  const last = RetryError.isInstance(err) ? err.lastError : err;
  return (
    NoObjectGeneratedError.isInstance(last) ||
    ((GatewayInvalidRequestError.isInstance(last) || GatewayResponseError.isInstance(last)) &&
      (last.statusCode === 400 || last.statusCode === 422))
  );
}

// Embedding failure is never fatal: callers store the chunk without a vector.
export async function embedText(
  text: string,
  abortSignal?: AbortSignal,
): Promise<number[] | null> {
  try {
    const result = await embedMany({
      model: "openai/text-embedding-3-small",
      values: [text],
      abortSignal,
      maxRetries: 1,
    });
    const embedding = result.embeddings[0];
    return embedding?.length === 1536 ? embedding : null;
  } catch {
    return null;
  }
}
