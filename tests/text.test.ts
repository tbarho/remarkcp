import { describe, expect, it } from "vitest";
import type { RmText } from "@/lib/rm";
import { layoutRootText, textBox } from "@/lib/rm/text";

const BODY = (7 * 226) / 72;
const doc = (paragraphs: RmText["paragraphs"], width = 936): RmText => ({ x: -468, y: 234, width, paragraphs });
const plain = (text: string) => ({ style: 1, text });

describe("layoutRootText", () => {
  it("lays out a 300k character word without spaces quickly and cuts at maxY", () => {
    const t0 = performance.now();
    const lines = layoutRootText(doc([plain("W".repeat(300_000))]));
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(lines.length).toBeGreaterThan(10);
    expect(lines.every((l) => l.width <= 936)).toBe(true);
  });


  it("puts the first body baseline at pos_y - 18 and steps by the paragraph's line height", () => {
    const lines = layoutRootText(
      doc([plain("a"), { style: 0, text: "b" }, { style: 2, text: "H" }, { style: 3, text: "s" }, { style: 4, text: "x" }, plain("z")]),
    );
    expect(lines.map((l) => l.y)).toEqual([216, 286, 436, 506, 541, 611]);
    expect(lines.map((l) => [l.size, l.bold])).toEqual([
      [BODY, false],
      [BODY, false],
      [(14 * 226) / 72, true],
      [(8 * 226) / 72, true],
      [BODY, false],
      [BODY, false],
    ]);
    expect(lines.every((l) => l.x === -468)).toBe(true);
  });

  it("treats unknown styles as body text", () => {
    expect(layoutRootText(doc([{ style: 99, text: "q" }]))[0]).toMatchObject({ size: BODY, bold: false, y: 216 });
  });

  it("advances over empty paragraphs without drawing them", () => {
    const lines = layoutRootText(doc([plain("a"), plain(""), { style: 4, text: "" }, plain("b")]));
    expect(lines.map((l) => [l.text, l.y])).toEqual([
      ["a", 216],
      ["b", 216 + 70 + 70 + 35 + 70 - 70],
    ]);
  });

  it("adds prefixes, indents the second bullet level and counts numbered paragraphs", () => {
    const lines = layoutRootText(
      doc([
        { style: 4, text: "a" },
        { style: 5, text: "b" },
        { style: 6, text: "c" },
        { style: 7, text: "d" },
        { style: 10, text: "e" },
        { style: 10, text: "f" },
        plain("g"),
        { style: 10, text: "h" },
      ]),
    );
    expect(lines.map((l) => l.text)).toEqual(["• a", "• b", "[ ] c", "[x] d", "1. e", "2. f", "g", "1. h"]);
    expect(lines.map((l) => l.x)).toEqual([-468, -428, -468, -468, -468, -468, -468, -468]);
  });

  it("wraps at spaces to the frame width, one line height per extra line", () => {
    const text = Array(12).fill("word").join(" ");
    const lines = layoutRootText(doc([plain(text)], 200));
    expect(lines.length).toBeGreaterThan(2);
    expect(lines.map((l) => l.text).join(" ")).toBe(text);
    expect(lines.every((l) => l.width <= 200)).toBe(true);
    expect(lines.map((l) => l.y)).toEqual(lines.map((_, i) => 216 + 70 * i));
  });

  it("breaks a word wider than the frame by characters", () => {
    const lines = layoutRootText(doc([plain(`ab ${"W".repeat(30)}`)], 100));
    expect(lines[0].text).toBe("ab");
    expect(lines.slice(1).every((l) => l.width <= 100)).toBe(true);
    expect(lines.slice(1).map((l) => l.text).join("")).toBe("W".repeat(30));
    // a frame narrower than one character still draws it
    expect(layoutRootText(doc([plain("WW")], 5)).map((l) => l.text)).toEqual(["W", "W"]);
  });

  it("measures with the bold table for headings, and U+2022 and unknown characters as the table says", () => {
    const [head] = layoutRootText(doc([{ style: 2, text: "A" }]));
    expect(head.width).toBeCloseTo((1479 / 2048) * ((14 * 226) / 72), 6);
    const [bullet] = layoutRootText(doc([{ style: 4, text: "" }, { style: 1, text: "•" }]));
    expect(bullet.width).toBeCloseTo((717 / 2048) * BODY, 6);
    const [fallback] = layoutRootText(doc([plain("é")]));
    expect(fallback.width).toBeCloseTo((1139 / 2048) * BODY, 6);
    const [bold] = layoutRootText(doc([{ style: 3, text: " " }]));
    expect(bold.width).toBeCloseTo((569 / 2048) * ((8 * 226) / 72), 6);
  });

  it("drops lines below twice the page height unless told otherwise", () => {
    const many = doc(Array.from({ length: 80 }, (_, i) => plain(String(i))));
    const lines = layoutRootText(many);
    expect(lines.at(-1)!.y).toBeLessThanOrEqual(3744);
    expect(lines.length).toBeLessThan(80);
    expect(layoutRootText(many, 1e6)).toHaveLength(80);
  });
});

describe("textBox", () => {
  it("is null without lines", () => {
    expect(textBox([])).toBeNull();
  });

  it("spans the lines from ascent above the first baseline to descent below the last", () => {
    const lines = layoutRootText(doc([plain("Hi"), plain("there")]));
    const box = textBox(lines)!;
    expect(box.x).toBe(-468);
    expect(box.width).toBeCloseTo(Math.max(...lines.map((l) => l.width)), 6);
    expect(box.y).toBeCloseTo(216 - 0.905 * BODY, 6);
    expect(box.height).toBeCloseTo(70 + (0.905 + 0.212) * BODY, 6);
  });
});
