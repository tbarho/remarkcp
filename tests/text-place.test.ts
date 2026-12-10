import { describe, expect, it } from "vitest";
import type { RmPage, RmStroke } from "@/lib/rm";
import { checkPageText, placeRootText } from "@/lib/remarkable/text-write";
import { layoutRootText, textBox } from "@/lib/rm/text";

const stroke = (pts: [number, number][], tool = 17, width = 16, thickness = 2): RmStroke => ({
  tool,
  color: "black",
  thickness,
  points: pts.map(([x, y]) => ({ x, y, speed: 0, direction: 0, width, pressure: 90 })),
});
const page = (strokes: RmStroke[] = []): RmPage => ({ text: "", highlights: [], strokes, rootText: null });
const paper = { w: 1404, h: 1872 };

describe("checkPageText", () => {
  it("T1: normalises line ends and trims the end", () => {
    expect(checkPageText("a\r\nb\rc  \n\n")).toBe("a\nb\nc");
    expect(checkPageText("\n x")).toBe("\n x");
  });

  it("T2: length, paragraph and character limits name the problem", () => {
    for (const bad of ["", " \n ", "x".repeat(1001)]) expect(() => checkPageText(bad)).toThrow("text must be 1 to 1000 characters");
    expect(checkPageText("x".repeat(1000))).toHaveLength(1000);
    expect(() => checkPageText(Array(31).fill("a").join("\n"))).toThrow("more than 30 paragraphs");
    expect(checkPageText(Array(30).fill("a").join("\n"))).toHaveLength(59);
    expect(() => checkPageText("abé")).toThrow("unsupported character at position 2");
    expect(() => checkPageText("a\tb")).toThrow("unsupported character at position 1");
    expect(() => checkPageText("a\u007f")).toThrow("unsupported character at position 1");
    // positions count in what the caller sent, CRLF included
    expect(() => checkPageText("a\r\nb\r\né")).toThrow("unsupported character at position 6");
    expect(checkPageText("~ !")).toBe("~ !");
  });
});

describe("placeRootText", () => {
  it("P1: an empty page gets the tablet's own frame position", () => {
    const r = placeRootText("Hello\nworld", page(), paper);
    expect(r.text).toMatchObject({ x: -468, y: 234, width: 936 });
    expect(r.text.paragraphs).toEqual([{ style: 1, text: "Hello" }, { style: 1, text: "world" }]);
    expect(r.lines).toBe(2);
    const box = textBox(layoutRootText(r.text))!;
    expect(r.bbox).toEqual({ x: box.x - 4, y: box.y - 4, width: box.width + 8, height: box.height + 8 });
  });

  it("P2: no paper means 1404 by 1872; a bigger paper is clamped", () => {
    expect(placeRootText("x", page(), null).text.y).toBe(234);
    expect(() => placeRootText("x", page(), { w: 3000, h: 4000 }, { x: 800, y: 0, width: 10, height: 100 })).toThrow("outside");
    expect(() => placeRootText("x", page(), { w: 3000, h: 4000 }, { x: 0, y: 1800, width: 10, height: 100 })).toThrow("outside");
  });

  it("P3: ink at the top moves pos_y down in steps of 8 to clear it", () => {
    const r = placeRootText("Hello", page([stroke([[-500, 150], [300, 250]])]), paper);
    expect(r.text.y).toBeGreaterThan(234);
    expect((r.text.y - 234) % 8).toBe(0);
    const box = textBox(layoutRootText(r.text))!;
    // ink bottom 250 + pen half width 1.8 + clearance 24, then the box padding
    expect(box.y).toBeGreaterThan(250 + 1.8 + 24 + 4 - 0.001);
  });

  it("P3b: ink 40 units below the box still moves pos_y, one body line of slack", () => {
    const base = placeRootText("Hello", page(), paper);
    const box = textBox(layoutRootText(base.text))!;
    const y = box.y + box.height + 40;
    const r = placeRootText("Hello", page([stroke([[-500, y], [-300, y + 10]])]), paper);
    expect(r.text.y).toBeGreaterThan(234);
    // ink 40 above the box moves it too
    const top = placeRootText("Hello", page([stroke([[-500, box.y - 50], [-300, box.y - 40]])]), paper);
    expect(top.text.y).toBeGreaterThan(234);
  });

  it("P4: ink beside the frame but outside the box does not move it", () => {
    const r = placeRootText("Hello", page([stroke([[650, 100], [690, 120]])]), paper);
    expect(r.text.y).toBe(234);
  });

  it("P5: a full page has no empty space", () => {
    const wall: RmStroke[] = [];
    for (let y = 0; y <= 1872; y += 40) wall.push(stroke([[-700, y], [700, y]]));
    expect(() => placeRootText("Hello", page(wall), paper)).toThrow("no empty space on page; pass region");
  });

  it("P6: text taller than the page has no empty space either", () => {
    expect(() => placeRootText(Array(30).fill("word").join("\n"), page(), paper)).toThrow("no empty space on page; pass region");
  });

  it("P7: a region puts the box top at region.y, x at region.x and width at region.width", () => {
    const region = { x: -300, y: 900, width: 600, height: 300 };
    const r = placeRootText("Hello\nthere", page(), paper, region);
    expect(r.text).toMatchObject({ x: -300, width: 600 });
    const box = textBox(layoutRootText(r.text))!;
    expect(box.y).toBeCloseTo(900, 6);
    expect(box.x).toBe(-300);
    expect(r.text.y).toBeCloseTo(900 + 37.885, 2);
  });

  it("P8: region refusals", () => {
    const ok = { x: -300, y: 900, width: 600, height: 300 };
    for (const region of [
      { ...ok, x: -703 },
      { ...ok, x: 200 },
      { ...ok, y: -1 },
      { ...ok, y: 1800 },
    ]) {
      expect(() => placeRootText("Hi", page(), paper, region)).toThrow("region is outside the page");
    }
    expect(() => placeRootText("one\ntwo\nthree", page(), paper, { ...ok, height: 100 })).toThrow("text does not fit the region");
    expect(() => placeRootText("Hi", page(), paper, { ...ok, width: 10 })).toThrow("text does not fit the region");
    const ink = page([stroke([[-310, 950], [-290, 960]])]);
    expect(() => placeRootText("Hi", ink, paper, ok)).toThrow("region overlaps existing ink");
    // above, below, left and right of the box
    const far = page([stroke([[-300, 100], [-290, 110]]), stroke([[600, 950], [610, 960]]), stroke([[-300, 1500], [-290, 1510]])]);
    expect(placeRootText("Hi", far, paper, ok).text.y).toBeGreaterThan(900);
  });

  it("P9: the width is rounded to what a float32 holds", () => {
    const r = placeRootText("Hi", page(), paper, { x: -300, y: 500, width: 600.3, height: 300 });
    expect(r.text.width).toBe(Math.fround(600.3));
  });
});
