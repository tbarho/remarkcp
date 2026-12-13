import { createCanvas, loadImage } from "@napi-rs/canvas";
import { RemarkableError } from "../remarkable";
import type { Pt } from "./write";

// Decoded bytes; as base64 this is 4 MiB, under the 4.5 MB Vercel request body limit.
export const MAX_PNG_BYTES = 3 * 1024 * 1024;
export const MAX_PNG_BASE64 = (MAX_PNG_BYTES / 3) * 4;
export const MAX_SIDE = 4096;
export const MAX_STROKES = 60_000;
// luminance below this is ink
const DARK = 160;
const PAGE_W = 1404;
const PAGE_H = 1872;
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function invalid(message: string): RemarkableError {
  return new RemarkableError("invalid_input", 0, message);
}

export function decodePng(base64: string): Buffer {
  const compact = base64.replace(/\s+/g, "");
  if (compact.length > MAX_PNG_BASE64) throw invalid("png is larger than 3 MB");
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) throw invalid("png is not base64");
  return Buffer.from(compact, "base64");
}

// Width and height from the IHDR chunk, read before anything is decoded.
export function pngSize(png: Buffer): { width: number; height: number } {
  if (png.length < 24 || !png.subarray(0, 8).equals(SIGNATURE) || png.toString("latin1", 12, 16) !== "IHDR") {
    throw invalid("not a PNG");
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (!width || !height) throw invalid("not a PNG");
  if (width > MAX_SIDE || height > MAX_SIDE) throw invalid(`image is larger than ${MAX_SIDE} px on a side`);
  return { width, height };
}

// The image on white, scaled to fit the page keeping its aspect and centred (page units: x centred
// on 0, y down from the top). One scanline per page unit row: each run of dark pixels becomes one
// two-point stroke at the row centre, from the run's left edge to its right edge.
export async function imageStrokes(png: Buffer): Promise<{ strokes: Pt[][]; width: number; height: number }> {
  const { width, height } = pngSize(png);
  let image: Awaited<ReturnType<typeof loadImage>>;
  try {
    image = await loadImage(png);
  } catch {
    throw invalid("unreadable PNG");
  }
  const scale = Math.min(PAGE_W / width, PAGE_H / height);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const ctx = createCanvas(w, h).getContext("2d");
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(image, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  const left = -w / 2;
  const top = (PAGE_H - h) / 2;
  const strokes: Pt[][] = [];
  for (let row = 0; row < h; row++) {
    const y = top + row + 0.5;
    let start = -1;
    for (let col = 0; col <= w; col++) {
      const i = (row * w + col) * 4;
      const dark = col < w && 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2] < DARK;
      if (dark && start < 0) start = col;
      else if (!dark && start >= 0) {
        if (strokes.length === MAX_STROKES) throw invalid("image too dense");
        strokes.push([{ x: left + start, y }, { x: left + col, y }]);
        start = -1;
      }
    }
  }
  return { strokes, width, height };
}
