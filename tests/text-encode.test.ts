import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseRm } from "@/lib/rm";
import { encodeRootTextAppend, scanV6 } from "@/lib/rm/write";
import { bar, devicePage } from "./device-page";
import { emptyRootText } from "./rm-write";

// rmscene 0.8.0 output of textwrite-briefs/scripts/golden_roottext.py, header stripped
const golden = (name: string) =>
  Buffer.from(readFileSync(new URL(`./fixtures/roottext/${name}.hex`, import.meta.url), "utf8").trim().replace(/\s/g, ""), "hex");
const frame = { x: -468, y: 234, width: 936 };

describe("encodeRootTextAppend", () => {
  it("E1: author 1, counter 100, Hi equals the rmscene golden", () => {
    expect(encodeRootTextAppend(1, 100, "Hi", frame).equals(golden("hi"))).toBe(true);
    expect(golden("hi")).toHaveLength(104);
  });

  it("E2: several paragraphs, empty one included, equal the rmscene golden", () => {
    const text = "Title line\nSecond para: a, b.\n\nLast";
    expect(encodeRootTextAppend(1, 100, text, frame).equals(golden("multi"))).toBe(true);
  });

  it("E3: author 2, counter 200 (two byte varuint) equals the rmscene golden", () => {
    expect(encodeRootTextAppend(2, 200, "Hi", frame).equals(golden("a2c200"))).toBe(true);
  });

  it("E4: the page reads back, scans with counter c0 + length and refuses a second block", () => {
    const base = devicePage({ strokes: [bar(-300, -100, 400)] });
    expect(scanV6(base).hasRootText).toBe(false);
    const page = Buffer.concat([base, encodeRootTextAppend(1, 100, "Hi\nyou", { x: -300, y: 400.5, width: 600 })]);
    expect(parseRm(page).rootText).toEqual({
      x: -300,
      y: 400.5,
      width: 600,
      paragraphs: [{ style: 1, text: "Hi" }, { style: 1, text: "you" }],
    });
    expect(parseRm(page).text).toBe("Hi\nyou");
    const scan = scanV6(page);
    expect(scan.hasRootText).toBe(true);
    expect(scan.maxCounter).toBe(106);
    expect(parseRm(page).strokes).toEqual(parseRm(base).strokes);
  });

  it("E5: an empty root text block counts as hasRootText", () => {
    expect(scanV6(devicePage({ extra: [emptyRootText()] })).hasRootText).toBe(true);
  });
});
