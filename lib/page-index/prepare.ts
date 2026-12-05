import { parseRm, strokesToSvg } from "../rm";
import { svgToPng } from "../rm/png";
import { hasCredentials } from "./credentials";

export type TextLayer = {
  provenance: "native" | "ocr" | "vision_summary";
  text: string;
};

export type PreparedPage = { pngBytes: Uint8Array; layers: TextLayer[] };

// null means the page is restricted: nothing from it may be stored or sent to a model.
export async function preparePage(rmBytes: Uint8Array): Promise<PreparedPage | null> {
  const parsed = parseRm(rmBytes);
  if (hasCredentials(parsed.text)) return null;
  const pngBytes = await svgToPng(strokesToSvg(parsed.strokes));
  const layers: TextLayer[] = parsed.text.trim()
    ? [{ provenance: "native", text: parsed.text }]
    : [];
  return { pngBytes, layers };
}

// The ocr layer is always kept, even when empty: it marks the version as OCR'd.
export function withOcr(
  layers: TextLayer[],
  result: { ocr: string; summary?: string },
): TextLayer[] | null {
  const out: TextLayer[] = [...layers, { provenance: "ocr", text: result.ocr }];
  if (result.summary?.trim()) {
    out.push({ provenance: "vision_summary", text: result.summary });
  }
  return hasCredentials(out.map((layer) => layer.text).join("\n")) ? null : out;
}
