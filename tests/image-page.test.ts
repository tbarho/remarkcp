import { describe, expect, it } from "vitest";
import { Cur, parseRm, penStyle } from "@/lib/rm";
import { MAX_PNG_BASE64, MAX_STROKES, decodePng, imageStrokes, pngSize } from "@/lib/rm/image";
import { encodeLinesAppend, encodeNewPage, scanV6 } from "@/lib/rm/write";
import { nextIdx } from "@/lib/remarkable/page-add";
import { AUTHOR } from "./device-page";
import { ihdrOnly, makePng, rect } from "./make-png";

const refused = (message: string) => expect.objectContaining({ code: "invalid_input", message });

describe("decodePng and pngSize", () => {
  it("I1: decodes base64 with whitespace, refuses oversize and non-base64 input", () => {
    const png = makePng(2, 2);
    const b64 = png.toString("base64");
    expect(decodePng(`${b64.slice(0, 8)}\n ${b64.slice(8)}`).equals(png)).toBe(true);
    expect(() => decodePng("A".repeat(MAX_PNG_BASE64 + 4))).toThrow(refused("png is larger than 3 MB"));
    expect(decodePng("A".repeat(MAX_PNG_BASE64)).length).toBe(3 * 1024 * 1024);
    expect(() => decodePng("abc")).toThrow(refused("png is not base64"));
    expect(() => decodePng("ab$d")).toThrow(refused("png is not base64"));
  });

  it("I2: reads the IHDR size and refuses anything else before decoding", () => {
    expect(pngSize(makePng(7, 5))).toEqual({ width: 7, height: 5 });
    expect(pngSize(ihdrOnly(4096, 4096))).toEqual({ width: 4096, height: 4096 });
    expect(() => pngSize(Buffer.from("hello world, not an image"))).toThrow(refused("not a PNG"));
    expect(() => pngSize(ihdrOnly(1, 1).subarray(0, 23))).toThrow(refused("not a PNG"));
    const notIhdr = ihdrOnly(1, 1);
    notIhdr.write("IDAT", 12, "latin1");
    expect(() => pngSize(notIhdr)).toThrow(refused("not a PNG"));
    expect(() => pngSize(ihdrOnly(0, 10))).toThrow(refused("not a PNG"));
    expect(() => pngSize(ihdrOnly(10, 0))).toThrow(refused("not a PNG"));
    expect(() => pngSize(ihdrOnly(4097, 10))).toThrow(refused("image is larger than 4096 px on a side"));
    expect(() => pngSize(ihdrOnly(10, 4097))).toThrow(refused("image is larger than 4096 px on a side"));
  });
});

describe("imageStrokes", () => {
  it("I3: one two-point stroke per dark run per row, at the row centre, in page units", async () => {
    // page sized, so one pixel is one page unit; x centred on 0, y down from the top
    const png = makePng(1404, 1872, (ctx) => {
      rect(100, 200, 50, 3)(ctx);
      rect(0, 1000, 1, 1)(ctx);
      rect(1400, 1500, 4, 1)(ctx);
      rect(10, 1700, 2, 1)(ctx);
      rect(14, 1700, 3, 1)(ctx);
    });
    const { strokes, width, height } = await imageStrokes(png);
    expect({ width, height }).toEqual({ width: 1404, height: 1872 });
    expect(strokes).toEqual([
      [{ x: -602, y: 200.5 }, { x: -552, y: 200.5 }],
      [{ x: -602, y: 201.5 }, { x: -552, y: 201.5 }],
      [{ x: -602, y: 202.5 }, { x: -552, y: 202.5 }],
      // a one pixel run still has length one
      [{ x: -702, y: 1000.5 }, { x: -701, y: 1000.5 }],
      // a run that reaches the right edge
      [{ x: 698, y: 1500.5 }, { x: 702, y: 1500.5 }],
      [{ x: -692, y: 1700.5 }, { x: -690, y: 1700.5 }],
      [{ x: -688, y: 1700.5 }, { x: -685, y: 1700.5 }],
    ]);
  });

  it("I4: composites alpha on white and thresholds luminance below 160", async () => {
    const png = makePng(1404, 1872, (ctx) => {
      rect(0, 0, 10, 1, "rgba(0,0,0,0.2)")(ctx);
      rect(0, 1, 10, 1, "rgba(0,0,0,0.9)")(ctx);
      rect(0, 2, 10, 1, "rgb(159,159,159)")(ctx);
      rect(0, 3, 10, 1, "rgb(160,160,160)")(ctx);
      rect(0, 4, 10, 1, "rgb(255,0,0)")(ctx);
      rect(0, 5, 10, 1, "rgb(0,255,255)")(ctx);
    });
    const ys = (await imageStrokes(png)).strokes.map((s) => s[0].y);
    // red has luminance 76; cyan 179; transparent pixels are white
    expect(ys).toEqual([1.5, 2.5, 4.5]);
  });

  it("I5: scales to fit the page keeping the aspect, centred", async () => {
    const wide = await imageStrokes(makePng(702, 468, rect(0, 0, 702, 468)));
    expect(wide.strokes).toHaveLength(936);
    expect(wide.strokes[0]).toEqual([{ x: -702, y: 468.5 }, { x: 702, y: 468.5 }]);
    expect(wide.strokes.at(-1)![0].y).toBe(1403.5);
    const tall = await imageStrokes(makePng(10, 40, rect(0, 0, 10, 40)));
    expect(tall.strokes).toHaveLength(1872);
    expect(tall.strokes[0]).toEqual([{ x: -234, y: 0.5 }, { x: 234, y: 0.5 }]);
    // a 4096 x 1 image is a third of a unit high: still one row
    const thin = await imageStrokes(makePng(4096, 1, rect(0, 0, 4096, 1)));
    expect(thin.strokes).toEqual([[{ x: -702, y: 936 }, { x: 702, y: 936 }]]);
  });

  it("I6: refuses an image past 60000 strokes and one that does not decode", async () => {
    const stripes = makePng(1404, 1872, (ctx) => {
      for (let x = 0; x < 1404; x += 2) rect(x, 0, 1, 1872)(ctx);
    });
    await expect(imageStrokes(stripes)).rejects.toThrow(refused("image too dense"));
    // exactly the cap is allowed: 60000 one pixel runs
    const cap = makePng(1404, 1872, (ctx) => {
      for (let x = 0; x < 1000; x += 2) rect(x, 0, 1, MAX_STROKES / 500)(ctx);
    });
    expect((await imageStrokes(cap)).strokes).toHaveLength(MAX_STROKES);
    await expect(imageStrokes(ihdrOnly(10, 10))).rejects.toThrow(refused("unreadable PNG"));
    await expect(imageStrokes(ihdrOnly(5000, 10))).rejects.toThrow(refused("image is larger than 4096 px on a side"));
  });
});

describe("encodeNewPage", () => {
  const strokes = [
    [{ x: -10, y: 5.5 }, { x: 20, y: 5.5 }],
    [{ x: 0, y: 6.5 }, { x: 1, y: 6.5 }],
  ];

  it("E1: a standalone page our parsers read, with the tablet author and one layer", () => {
    const rm = encodeNewPage(AUTHOR, 3, strokes);
    expect(rm.subarray(0, 43).toString("latin1")).toBe("reMarkable .lines file, version=6          ");
    const page = parseRm(rm);
    expect(page.strokes.map((s) => s.points.map(({ x, y }) => ({ x, y })))).toEqual(strokes);
    for (const s of page.strokes) {
      expect(s).toMatchObject({ tool: 17, color: "black", thickness: 0.7 });
      for (const p of s.points) expect(p).toMatchObject({ width: 5, pressure: 90, speed: 0, direction: 0 });
      // drawn width: fineliner 1.8 * 0.7, rows one unit apart overlap slightly
      expect(penStyle(s)!.width).toBeCloseTo(1.26);
    }
    expect(page.text).toBe("");
    const scan = scanV6(rm);
    expect(scan).toMatchObject({
      authors: new Map([[3, AUTHOR]]),
      hasRootGroup: true,
      hasAuthorBlock: true,
      hasRootText: false,
      lastLineParent: [0, 11],
      maxLineId: [3, 15],
      maxCounter: 15,
      paper: { w: 1404, h: 1872 },
    });
  });

  it("E3: line items are chained: the first after 0:0, each next after the one before, right 0:0", () => {
    const ids = (rm: Buffer, from: number) => {
      const out: string[][] = [];
      const cur = new Cur(rm, from);
      while (cur.left > 0) {
        const size = cur.u32();
        cur.bytes(3);
        const type = cur.u8();
        const body = new Cur(cur.bytes(size));
        if (type === 0x05) out.push([1, 2, 3, 4].map((i) => body.id(i).join(":")));
      }
      return out;
    };
    expect(ids(encodeNewPage(AUTHOR, 3, [...strokes, strokes[0]]), 43)).toEqual([
      ["0:11", "3:14", "0:0", "0:0"],
      ["0:11", "3:15", "3:14", "0:0"],
      ["0:11", "3:16", "3:15", "0:0"],
    ]);
    // the stroke tools' append is unchanged
    expect(ids(encodeLinesAppend([0, 11], 2, 40, strokes), 0)).toEqual([
      ["0:11", "2:40", "0:0", "0:0"],
      ["0:11", "2:41", "0:0", "0:0"],
    ]);
  });

  it("E2: a page with no strokes still has the layer tree", () => {
    const rm = encodeNewPage(AUTHOR, 1, []);
    expect(parseRm(rm).strokes).toEqual([]);
    const scan = scanV6(rm);
    expect(scan).toMatchObject({ hasRootGroup: true, maxCounter: 13 });
    expect(scan.lastLineParent).toBeUndefined();
  });
});

describe("nextIdx", () => {
  it("N1: a key after every existing one", () => {
    expect(nextIdx(["ba", "bb"])).toBe("bc");
    expect(nextIdx(["bc", "ba"])).toBe("bd");
    expect(nextIdx(["ba", "bz"])).toBe("bzn");
    expect(nextIdx(["b9"])).toBe("b9n");
    expect(nextIdx(["B"])).toBe("Bn");
    expect(nextIdx([""])).toBe("n");
    for (const v of [["ba", "bz"], ["b9"], ["a", "Z"], ["zz"]]) {
      const next = nextIdx(v);
      for (const old of v) expect(next > old).toBe(true);
    }
  });
});
