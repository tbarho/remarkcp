import { generateObject } from "ai";
import { z } from "zod";

const ocrSchema = z.object({
  ocr: z.string(),
  summary: z.string().optional(),
});

export async function ocrPage(pngBytes: Uint8Array): Promise<{ ocr: string; summary?: string }> {
  const result = await generateObject({
    model: "google/gemini-2.5-flash",
    schema: ocrSchema,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            image: pngBytes,
          },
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

export async function embedText(text: string): Promise<number[] | null> {
  const { embedMany } = await import("ai");
  try {
    const result = await embedMany({ model: "openai/text-embedding-3-small", values: [text] });
    const embedding = result.embeddings[0];
    return embedding?.length === 1536 ? embedding : null;
  } catch {
    return null;
  }
}
