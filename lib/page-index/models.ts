import { embedMany, generateObject } from "ai";
import { z } from "zod";

const ocrSchema = z.object({
  ocr: z.string(),
  summary: z.string().optional(),
});

export async function ocrPage(
  pngBytes: Uint8Array,
  abortSignal?: AbortSignal,
): Promise<{ ocr: string; summary?: string }> {
  const result = await generateObject({
    model: "google/gemini-2.5-flash",
    schema: ocrSchema,
    abortSignal,
    maxRetries: 1,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", image: pngBytes },
          {
            type: "text",
            text: "Return ocr (verbatim handwriting transcription) and summary (one index line plus a short layout description when the page is a sketch/diagram).",
          },
        ],
      },
    ],
  });
  return result.object;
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
