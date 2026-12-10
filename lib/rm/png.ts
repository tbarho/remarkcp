import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

const MAX_HEIGHT = 1200;
const MAX_WIDTH = 2400;
const require = createRequire(import.meta.url);
let ready: Promise<void> | undefined;

function wasm(): Promise<void> {
  ready ??= initWasm(
    readFile(
      require.resolve(
        /* turbopackIgnore: true */ "@resvg/resvg-wasm/index_bg.wasm",
      ),
    ),
  ).catch((err: unknown) => {
    ready = undefined;
    throw err;
  });
  return ready;
}

let fonts: Promise<Uint8Array[]> | undefined;

// Liberation Sans from pdf.js: resvg-wasm has no system fonts, so typed text needs these.
function fontBuffers(): Promise<Uint8Array[]> {
  fonts ??= Promise.all(
    ["Regular", "Bold"].map((weight) =>
      readFile(
        require.resolve(
          /* turbopackIgnore: true */ `pdfjs-dist/standard_fonts/LiberationSans-${weight}.ttf`,
        ),
      ),
    ),
  ).catch((err: unknown) => {
    fonts = undefined;
    throw err;
  });
  return fonts;
}

// Opens the SVG fitted to the output caps; the caller frees it.
async function fitted(svg: string): Promise<InstanceType<typeof Resvg>> {
  await wasm();
  let font: { loadSystemFonts: boolean; fontBuffers?: Uint8Array[]; defaultFontFamily?: string } = {
    loadSystemFonts: false,
  };
  if (svg.includes("<text")) {
    // a missing font costs the typed text, not the ink
    try {
      font = { loadSystemFonts: false, fontBuffers: await fontBuffers(), defaultFontFamily: "Liberation Sans" };
    } catch (err) {
      console.warn("render: fonts unavailable", (err as NodeJS.ErrnoException).code ?? (err as Error).name);
    }
  }
  const open = (fitTo: { mode: "height" | "width"; value: number }) => new Resvg(svg, { fitTo, font });
  let resvg = open({ mode: "height", value: MAX_HEIGHT });
  const ratio = resvg.width / resvg.height;
  // very wide canvases fit to the width cap; a fitted side under 1 px is out of range
  const wideHeight = MAX_WIDTH / ratio;
  const fitTo =
    ratio * MAX_HEIGHT <= MAX_WIDTH
      ? undefined
      : { mode: "width" as const, value: MAX_WIDTH };
  if (ratio * MAX_HEIGHT < 1 || (fitTo && wideHeight < 1)) {
    resvg.free();
    throw new Error("canvas aspect out of range");
  }
  if (fitTo) {
    resvg.free();
    resvg = open(fitTo);
  }
  return resvg;
}

export async function svgToPng(svg: string): Promise<Uint8Array> {
  const resvg = await fitted(svg);
  try {
    return resvg.render().asPng();
  } finally {
    resvg.free();
  }
}

// Pixels that are not near white after compositing on white, at the svgToPng size.
export async function nonWhitePixels(svg: string): Promise<number> {
  const resvg = await fitted(svg);
  try {
    const { pixels } = resvg.render();
    let n = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const a = pixels[i + 3] / 255;
      const over = (c: number) => c * a + 255 * (1 - a);
      if (Math.min(over(pixels[i]), over(pixels[i + 1]), over(pixels[i + 2])) < 250) n++;
    }
    return n;
  } finally {
    resvg.free();
  }
}
