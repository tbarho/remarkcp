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
  const ratio = resvg.width / resvg.height;
  // very wide canvases fit to the width cap, very narrow or flat ones to 1 px: never request < 1 px
  const fitTo =
    ratio * MAX_HEIGHT < 1
      ? { mode: "width" as const, value: 1 }
      : ratio * MAX_HEIGHT <= MAX_WIDTH
        ? undefined
        : MAX_WIDTH / ratio < 1
          ? { mode: "height" as const, value: 1 }
          : { mode: "width" as const, value: MAX_WIDTH };
  if (fitTo) {
    resvg.free();
    resvg = open(fitTo);
  }
  try {
    return resvg.render().asPng();
  } finally {
    resvg.free();
  }
}
