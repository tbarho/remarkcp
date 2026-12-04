import { parseRm, strokesToSvg } from "../remarkable";
import { svgToPng } from "../rm/png";
import type { TextLayer } from "./index";
import { hasCredentials } from "./credentials";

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
