import { createCanvas, type SKRSContext2D } from "@napi-rs/canvas";

// A synthetic PNG: transparent w x h canvas, then draw.
export function makePng(w: number, h: number, draw: (ctx: SKRSContext2D) => void = () => undefined): Buffer {
  const canvas = createCanvas(w, h);
  draw(canvas.getContext("2d"));
  return canvas.toBuffer("image/png");
}

export const rect = (x: number, y: number, w: number, h: number, fill = "black") => (ctx: SKRSContext2D) => {
  ctx.fillStyle = fill;
  ctx.fillRect(x, y, w, h);
};

// Only a signature and an IHDR chunk with the given size: enough for the size check, not an image.
export function ihdrOnly(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  b[24] = 8;
  b[25] = 6;
  return b;
}
