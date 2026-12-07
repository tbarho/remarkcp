import { hasCredentials } from "../page-index/credentials";
import { getSql, hashRmBytes } from "../page-index";
import { ocrPageWithUsage } from "../page-index/models";

const OCR_TIMEOUT_MS = 30_000;

// OCR text for a rendered page (PDF background plus ink), cached by the PNG's SHA-256.
// null means it could not be done (no database, missing table, model failure); the caller
// treats that as no text. Text that looks like a credential is cached as restricted and
// never returned.
export async function ocrRenderedPage(png: Uint8Array): Promise<string | null> {
  const sql = getSql();
  if (!sql) return null;
  const sha256 = hashRmBytes(png);
  try {
    const [hit] = await sql<{ text: string; restricted: boolean }[]>`
      SELECT text, restricted FROM pdf_page_ocr WHERE sha256 = ${sha256}
    `;
    if (hit) return hit.restricted ? "" : hit.text;

    const { object, usage } = await ocrPageWithUsage(png, AbortSignal.timeout(OCR_TIMEOUT_MS));
    console.log("pdf_ocr usage", usage?.inputTokens ?? 0, usage?.outputTokens ?? 0);
    const restricted = hasCredentials(object.ocr);
    const text = restricted ? "" : object.ocr.trim();
    await sql`
      INSERT INTO pdf_page_ocr (sha256, text, restricted)
      VALUES (${sha256}, ${text}, ${restricted})
      ON CONFLICT (sha256) DO NOTHING
    `;
    return text;
  } catch {
    return null;
  }
}
