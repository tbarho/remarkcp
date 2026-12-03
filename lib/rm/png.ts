import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

const MAX_HEIGHT = 1200;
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
  const resvg = new Resvg(svg, {
    fitTo: { mode: "height", value: MAX_HEIGHT },
    font: { loadSystemFonts: false },
  });
  try {
    return resvg.render().asPng();
  } finally {
    resvg.free();
  }
}
