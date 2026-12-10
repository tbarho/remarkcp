import { describe, expect, it } from "vitest";
import type { RmPage, RmStroke } from "@/lib/rm";
import { placeText } from "@/lib/remarkable/stroke-write";

const stroke = (pts: [number, number][], tool = 17, width = 16, thickness = 2): RmStroke => ({
  tool,
  color: "black",
  thickness,
  points: pts.map(([x, y]) => ({ x, y, speed: 0, direction: 0, width, pressure: 90 })),
});
const page = (strokes: RmStroke[] = [], text = ""): RmPage => ({ text, highlights: [], strokes, rootText: null });
const paper = { w: 1404, h: 1872 };
const minY = (r: { strokes: { y: number }[][] }) => Math.min(...r.strokes.flat().map((p) => p.y));
const minX = (r: { strokes: { x: number }[][] }) => Math.min(...r.strokes.flat().map((p) => p.x));

describe("placeText", () => {
  it("P1: an empty page gets the top left margin", () => {
    const r = placeText("HI", page(), paper);
    expect(minX(r)).toBeCloseTo(-702 + 72 + 1 * 5);
    expect(minY(r)).toBeCloseTo(72, 0);
    expect(r.bbox.x).toBeLessThan(minX(r));
  });

  it("P1: no SceneInfo paper means 1404 by 1872", () => {
    expect(minX(placeText("HI", page(), null))).toBeCloseTo(-702 + 72 + 5);
  });

  it("P2: with ink the text goes below the lowest ink", () => {
    const r = placeText("HI", page([stroke([[0, 100], [50, 400]])]), paper);
    // ink bottom 400 + width 16*2/4*1.8/2 + clearance
    expect(minY(r)).toBeGreaterThan(424);
  });

  it("P3: ink to the bottom edge leaves a gap at the top right, found by the scan", () => {
    const wall = stroke([[-700, 1800], [100, 1800]]);
    const left = stroke([[-700, 60], [-300, 200]]);
    const r = placeText("HI", page([wall, left]), paper);
    expect(minY(r)).toBeLessThan(200);
    expect(minX(r)).toBeGreaterThan(-300);
  });

  it("P3: the scan skips a row crowded with ink and takes the next free band", () => {
    const rows = [stroke([[-690, 100], [690, 100]]), stroke([[-700, 1800], [100, 1800]])];
    const r = placeText("HI", page(rows), paper);
    expect(minY(r)).toBeGreaterThan(100);
  });

  it("P3: the scan takes a gap to the left of ink in the same row", () => {
    const wall = stroke([[-700, 1800], [100, 1800]]);
    const right = stroke([[200, 60], [300, 200]]);
    const r = placeText("HI", page([wall, right]), paper);
    expect(minX(r)).toBeLessThan(-500);
    expect(minY(r)).toBeLessThan(200);
  });

  it("P4: a full page has no empty space", () => {
    const ink: RmStroke[] = [];
    for (let y = 0; y <= 1872; y += 40) ink.push(stroke([[-700, y], [700, y]]));
    expect(() => placeText("HI", page(ink), paper)).toThrow("no empty space on page; pass region");
  });

  it("P5: a region that fits is used as is", () => {
    const r = placeText("HI", page([stroke([[0, 100], [10, 110]])]), paper, { x: -600, y: 1000, width: 400, height: 200 });
    expect(minX(r)).toBeCloseTo(-600 + 5, 0);
    expect(minY(r)).toBeCloseTo(1000, 0);
  });

  it("P6: a region over ink is refused, and the clearance counts", () => {
    const ink = page([stroke([[-560, 1030], [-545, 1030]])]);
    expect(() => placeText("HI", ink, paper, { x: -600, y: 1000, width: 400, height: 200 })).toThrow("region overlaps existing ink");
    const near = page([stroke([[-560, 1000 + 130], [-540, 1000 + 130]])]);
    expect(() => placeText("HI", near, paper, { x: -600, y: 1000, width: 400, height: 200 })).not.toThrow();
  });

  it("P7: a region outside the page is refused", () => {
    for (const region of [
      { x: -800, y: 100, width: 100, height: 100 },
      { x: 650, y: 100, width: 100, height: 100 },
      { x: 0, y: -1, width: 100, height: 100 },
      { x: 0, y: 1800, width: 100, height: 100 },
    ]) {
      expect(() => placeText("HI", page(), paper, region)).toThrow("region is outside the page");
    }
  });

  it("P8: a region too short is refused", () => {
    expect(() => placeText("HI", page(), paper, { x: -600, y: 100, width: 400, height: 20 })).toThrow("text does not fit the region");
  });

  it("P9: typed text needs a region", () => {
    expect(() => placeText("HI", page([], "typed"), paper)).toThrow("page has typed text; pass region");
    expect(() => placeText("HI", page([], "typed"), paper, { x: -600, y: 1000, width: 400, height: 200 })).not.toThrow();
  });

  it("P10: non-finite points and empty strokes are ignored", () => {
    const odd = [stroke([[NaN, 5], [Infinity, 9]]), { ...stroke([]), points: [] }];
    expect(minY(placeText("HI", page(odd), paper))).toBeCloseTo(72, 0);
  });

  it("P11: a larger paper is clamped to 1404 by 1872", () => {
    const r = placeText("HI", page(), { w: 1620, h: 2160 });
    expect(minX(r)).toBeCloseTo(-702 + 72 + 5);
    const tall = placeText("AB AB AB AB AB AB AB AB AB AB AB AB AB AB AB AB", page(), { w: 1620, h: 2160 });
    expect(Math.max(...tall.strokes.flat().map((p) => p.y))).toBeLessThan(1872 - 72);
  });

  it("P12: eraser-free widths: highlighter pads by 15 and fineliner by its width", () => {
    const hl = page([stroke([[0, 100], [50, 100]], 5, 16, 2)]);
    const fl = page([stroke([[0, 100], [50, 100]], 17, 16, 2)]);
    // highlighter width max(15, mean w 4)=15 -> pad 7.5+24; fineliner 1.8*T=3.6 -> pad 1.8+24
    expect(minY(placeText("HI", hl, paper))).toBeCloseTo(Math.max(72, 100 + 7.5 + 24), 0);
    expect(minY(placeText("HI", fl, paper))).toBeCloseTo(Math.max(72, 100 + 1.8 + 24), 0);
  });
});
