import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

const MAX_HEIGHT = 1200;
let ready: Promise<void> | undefined;

function wasm(): Promise<void> {
  ready ??= initWasm(
    readFile(join(process.cwd(), "node_modules/@resvg/resvg-wasm/index_bg.wasm")),
  );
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
