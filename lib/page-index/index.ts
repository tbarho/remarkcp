import { createHash } from "node:crypto";
import { parseRm, strokesToSvg } from "../rm";
import { svgToPng } from "../rm/png";

export class PageIndexError extends Error {
  constructor(
    readonly code: "unavailable" | "restricted" | "already_indexed",
    message = code,
  ) {
    super(message);
    this.name = "PageIndexError";
  }
}

export type PageVersion = {
  assetId: string;
  sha256: string;
  pngBytes: Uint8Array;
  nativeText: string;
  restricted: boolean;
};

export type TextLayer = {
  provenance: "native" | "ocr" | "vision" | "vision_summary";
  text: string;
};

export type IngestResult = {
  version: PageVersion;
  layers: TextLayer[];
  needsModel: boolean;
};

const CRED_PATTERNS = [
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/,
  /(?:password|passwd|pwd|token|secret|api[_-]?key)/i,
  /\b(?:[0-9]{3}[- ]?[0-9]{2}[- ]?[0-9]{4})\b/,
  /\b(?:[0-9]{4}[- ]?[0-9]{4}[- ]?[0-9]{4}[- ]?[0-9]{4})\b/,
];

function hasCredentials(text: string): boolean {
  return CRED_PATTERNS.some((pattern) => pattern.test(text));
}

export function hashRmBytes(rmBytes: Uint8Array): string {
  return createHash("sha256").update(rmBytes).digest("hex");
}

export async function ingestPage(
  rmBytes: Uint8Array,
  assetId: string,
  existingHashes: Set<string>,
): Promise<IngestResult> {
  const sha256 = hashRmBytes(rmBytes);
  if (existingHashes.has(sha256)) {
    throw new PageIndexError("already_indexed");
  }

  const parsed = parseRm(rmBytes);
  const nativeText = parsed.text;

  if (hasCredentials(nativeText)) {
    const svg = strokesToSvg(parsed.strokes);
    const pngBytes = await svgToPng(svg);
    return {
      version: { assetId, sha256, pngBytes, nativeText, restricted: true },
      layers: [],
      needsModel: false,
    };
  }

  const svg = strokesToSvg(parsed.strokes);
  const pngBytes = await svgToPng(svg);

  return {
    version: { assetId, sha256, pngBytes, nativeText, restricted: false },
    layers: [{ provenance: "native", text: nativeText }],
    needsModel: true,
  };
}

export async function addOcrLayers(
  result: IngestResult,
  ocrFn: (pngBytes: Uint8Array) => Promise<{ ocr: string; summary?: string }>,
): Promise<IngestResult> {
  if (!result.needsModel || result.version.restricted) {
    return result;
  }

  try {
    const { ocr, summary } = await ocrFn(result.version.pngBytes);

    if (hasCredentials(ocr)) {
      return {
        ...result,
        version: { ...result.version, restricted: true },
        layers: [],
        needsModel: false,
      };
    }

    const layers: TextLayer[] = [
      ...result.layers,
      { provenance: "vision", text: ocr },
    ];

    if (summary) {
      layers.push({ provenance: "vision_summary", text: summary });
    }

    return { ...result, layers, needsModel: false };
  } catch {
    return result;
  }
}
