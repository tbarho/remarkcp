import { RemarkableError } from "../remarkable";

// Decoded bytes; as base64 this is 4 MiB, under the 4.5 MB Vercel request body limit.
export const MAX_PNG_BYTES = 3 * 1024 * 1024;
export const MAX_PNG_BASE64 = (MAX_PNG_BYTES / 3) * 4;
export const MAX_SIDE = 4096;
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
