import { hasCredentials } from "../page-index/credentials";
import {
  type Sql,
  type VersionRef,
  getSql,
  hashRmBytes,
  putLayers,
  putVersion,
  restrictVersion,
} from "../page-index";
import { embedText, transcribePage } from "../page-index/models";
import type { TextLayer } from "../page-index/prepare";

const OCR_TIMEOUT_MS = 30_000;
const EMBED_TIMEOUT_MS = 20_000;

export type PageAsset = { assetId: string; notebookId: string };

// Vision transcription of a rendered PDF page. Throws when the model fails.
export async function transcribe(png: Uint8Array, signal: AbortSignal): Promise<string> {
  const { object, usage } = await transcribePage(png, signal);
  console.log("pdf_ocr usage", usage?.inputTokens ?? 0, usage?.outputTokens ?? 0);
  return object.ocr.trim();
}

// Writes one text layer of a rendered page into the page index (version, layer, chunk,
// embedding). Text that looks like a credential is stored as a restricted version with no
// text; returns false for it.
export async function indexPageText(
  sql: Sql,
  ref: VersionRef,
  png: Uint8Array,
  layer: TextLayer,
  signal: AbortSignal = AbortSignal.timeout(EMBED_TIMEOUT_MS),
): Promise<boolean> {
  if (hasCredentials(layer.text)) {
    await restrictVersion(sql, ref);
    return false;
  }
  const embedding = layer.text.trim() ? await embedText(layer.text, signal) : null;
  await putLayers(sql, await putVersion(sql, ref, png), [{ ...layer, embedding }]);
  return true;
}

// OCR text for a rendered page (PDF background plus ink). The page index is the cache:
// a version keyed by the PNG's SHA-256 with an ocr layer. null means it could not be done
// (no database, schema missing, model failure); the caller treats that as no text. Text
// that looks like a credential comes back as ''. Failing to store the text never fails
// the read. asset is null for pages whose id may not be used as a storage key.
export async function ocrRenderedPage(
  png: Uint8Array,
  asset: PageAsset | null,
): Promise<string | null> {
  const sql = getSql();
  if (!sql) return null;
  const sha256 = hashRmBytes(png);
  try {
    if (asset) {
      const [hit] = await sql<{ text: string; restricted: boolean }[]>`
        SELECT v.restricted, l.text FROM page_versions v
        LEFT JOIN page_text_layers l ON l.version_id = v.id AND l.provenance = 'ocr'
        WHERE v.asset_id = ${asset.assetId} AND v.sha256 = ${sha256}
          AND (v.restricted OR l.id IS NOT NULL)
      `;
      if (hit) return hit.restricted ? "" : hit.text;
    }

    const text = await transcribe(png, AbortSignal.timeout(OCR_TIMEOUT_MS));
    if (asset) {
      try {
        const ref = { ...asset, sha256, entryHash: sha256 };
        await indexPageText(sql, ref, png, { provenance: "ocr", text });
      } catch (err) {
        console.error("pdf_ocr index failed", err instanceof Error ? err.name : "unknown");
      }
    }
    return hasCredentials(text) ? "" : text;
  } catch (err) {
    console.warn("pdf_ocr failed", err instanceof Error ? err.name : "unknown");
    return null;
  }
}
