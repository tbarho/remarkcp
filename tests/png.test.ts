import { describe, expect, it, vi } from "vitest";
import { pngPixels } from "./png-pixels";

const svg = (w: number, h: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="black"/></svg>`;

describe("svgToPng", () => {
  it("retries the wasm load after a failed init", async () => {
    const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const readFile = vi.fn().mockRejectedValueOnce(new Error("disk")).mockImplementation(real.readFile);
    vi.doMock("node:fs/promises", () => ({ ...real, readFile }));
    vi.resetModules();
    const { svgToPng } = await import("@/lib/rm/png");
    await expect(svgToPng(svg(10, 10))).rejects.toThrow("disk");
    const img = pngPixels(await svgToPng(svg(1404, 1872)));
    expect([img.width, img.height]).toEqual([900, 1200]);
    expect(readFile).toHaveBeenCalledTimes(2);
    vi.doUnmock("node:fs/promises");
  });

  it("fits wide canvases to 2400 px and tall ones to 1200 px", async () => {
    const { svgToPng } = await import("@/lib/rm/png");
    const wide = pngPixels(await svgToPng(svg(6000, 300)));
    expect([wide.width, wide.height]).toEqual([2400, 120]);
    const mid = pngPixels(await svgToPng(svg(1600, 800)));
    expect([mid.width, mid.height]).toEqual([2400, 1200]);
  });

  it("rejects canvases whose fitted side would be under 1 px", async () => {
    const { svgToPng } = await import("@/lib/rm/png");
    await expect(svgToPng(svg(3, 14400))).rejects.toThrow("canvas aspect out of range");
    await expect(svgToPng(svg(100000, 3))).rejects.toThrow("canvas aspect out of range");
    await expect(svgToPng(svg(14400, 0.0001))).rejects.toThrow("canvas aspect out of range");
    const edge = pngPixels(await svgToPng(svg(2400, 1200)));
    expect([edge.width, edge.height]).toEqual([2400, 1200]);
  });
});

describe("typed text", () => {
  const textSvg = (family: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100"><rect width="400" height="100" fill="white"/><text x="10" y="60" font-family="${family}" font-size="40" fill="black">Hello</text></svg>`;

  it("draws text from the bundled Liberation Sans, and falls back to it for another family", async () => {
    const { nonWhitePixels } = await import("@/lib/rm/png");
    expect(await nonWhitePixels(textSvg("Liberation Sans"))).toBeGreaterThan(200);
    expect(await nonWhitePixels(textSvg("No Such Family"))).toBeGreaterThan(200);
  });
});
