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

export async function svgToPng(svg: string): Promise<Uint8Array> {
  await wasm();
  const open = (fitTo: { mode: "height" | "width"; value: number }) =>
    new Resvg(svg, { fitTo, font: { loadSystemFonts: false } });
  let resvg = open({ mode: "height", value: MAX_HEIGHT });
  // very wide canvases fit to the width cap instead
  if ((resvg.width / resvg.height) * MAX_HEIGHT > MAX_WIDTH) {
    resvg.free();
    resvg = open({ mode: "width", value: MAX_WIDTH });
  }
  try {
    return resvg.render().asPng();
  } finally {
    resvg.free();
  }
}
