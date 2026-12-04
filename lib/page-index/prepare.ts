import { parseRm, strokesToSvg } from "../remarkable";
import { svgToPng } from "../rm/png";
import type { TextLayer } from "./index";

const CRED_PATTERNS = [
  /(?:password|passwd|pwd|token|secret|api[_-]?key|pin|passcode)\s*[:=]\s*\S+/i,
  /\b(?:bearer|sk-)[a-z0-9_-]{20,}\b/i,
  /\b[0-9]{13,19}\b/,
  /\b[0-9]{3}[- ][0-9]{2}[- ][0-9]{4}\b/,
];

function hasCredentials(text: string): boolean {
  return CRED_PATTERNS.some((pattern) => pattern.test(text));
}

export type PreparedPage = {
  assetId: string;
  sha256: string;
  pngBytes: Uint8Array | null;
  nativeText: string;
  restricted: boolean;
  layers: TextLayer[];
};

export async function preparePage(
  rmBytes: Uint8Array,
  assetId: string,
  sha256: string,
): Promise<PreparedPage> {
  const parsed = parseRm(rmBytes);
  const nativeText = parsed.text;

  if (hasCredentials(nativeText)) {
    return {
      assetId,
      sha256,
      pngBytes: null,
      nativeText: "",
      restricted: true,
      layers: [],
    };
  }

  const svg = strokesToSvg(parsed.strokes);
  const pngBytes = await svgToPng(svg);

  return {
    assetId,
    sha256,
    pngBytes,
    nativeText,
    restricted: false,
    layers: [{ provenance: "native", text: nativeText }],
  };
}
