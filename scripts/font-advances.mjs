// Dev only: prints the ADVANCE table of lib/rm/text.ts (Liberation Sans, units of 2048 per em).
import { createRequire } from "node:module";
import { GlobalFonts, createCanvas } from "@napi-rs/canvas";

const require = createRequire(import.meta.url);
const ctx = createCanvas(10, 10).getContext("2d");
const out = {};
for (const [name, file, family] of [
  ["regular", "LiberationSans-Regular.ttf", "LibRegular"],
  ["bold", "LiberationSans-Bold.ttf", "LibBold"],
]) {
  GlobalFonts.registerFromPath(require.resolve(`pdfjs-dist/standard_fonts/${file}`), family);
  ctx.font = `2048px "${family}"`;
  const adv = [];
  for (let c = 0x20; c <= 0x7e; c++) adv.push(Math.round(ctx.measureText(String.fromCharCode(c)).width));
  adv.push(Math.round(ctx.measureText("•").width));
  out[name] = adv;
}
console.log(JSON.stringify(out));
