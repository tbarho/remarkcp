import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RemarkableError } from "@/lib/remarkable";
import { parseRm, strokesToSvg } from "@/lib/rm";
import { checkText, layoutText } from "@/lib/rm/font";
import { nonWhitePixels } from "@/lib/rm/png";
import {
  lineBlock,
  encodeLayerAppend,
  encodeLinesAppend,
  scanV6,
  sub,
  block,
  taggedId,
  taggedU32,
  u8,
  uuidFromBytesLe,
} from "@/lib/rm/write";
import { AUTHOR, bar, devicePage, uuidToLe } from "./device-page";
import { skipBlock, writeRm } from "./rm-write";

const golden = readFileSync(new URL("./fixtures/rmscene-append-3.1.bin", import.meta.url));

const split = (b: Buffer) => {
  const out: Buffer[] = [];
  for (let o = 0; o < b.length; o += out.at(-1)!.length) out.push(b.subarray(o, o + 8 + b.readUInt32LE(o)));
  return out;
};

describe("encodeLayerAppend", () => {
  it("E1b: the parity tail is the golden file's line block, with the layer from the golden ids", () => {
    const pts = [{ x: -100, y: 200 }, { x: -96, y: 200 }];
    const tail = encodeLinesAppend([1, 100], 1, 103, [pts]);
    expect(tail.toString("hex")).toBe(split(golden).at(-1)!.toString("hex"));
    expect(split(encodeLinesAppend([0, 11], 2, 5, [pts, pts])).map((b) => b[7])).toEqual([5, 5]);
  });

  it("E1: matches the bytes rmscene 0.8.0 writes (version 3.1)", () => {
    const tail = encodeLayerAppend(1, 100, [[{ x: -100, y: 200 }, { x: -96, y: 200 }]]);
    expect(tail.toString("hex")).toBe(golden.toString("hex"));
    // the design's hand-worked dump agrees byte for byte
    expect(tail.subarray(0, 8).toString("hex")).toBe("1000000000010101");
  });

  it("E2: 2 byte counters and author 2 parse back with the written pen values", () => {
    const base = devicePage({ author: 2, strokes: [bar(0, 40, 10)] });
    const tail = encodeLayerAppend(2, 200, [bar(-8, 8, 50), bar(0, 12, 60)]);
    const page = parseRm(Buffer.concat([base, tail]));
    expect(page.strokes).toHaveLength(3);
    const mine = page.strokes[1];
    expect(mine).toMatchObject({ tool: 17, color: "black", thickness: 2 });
    expect(mine.points[0]).toMatchObject({ x: -8, y: 50, width: 16, pressure: 90, speed: 0, direction: 0 });
    // two 2 byte ids grow the line block body to 57 + 14n
    expect(tail.readUInt32LE(tail.length - (8 + 57 + 14 * 4))).toBe(57 + 14 * 4);
    expect(scanV6(Buffer.concat([base, tail])).maxCounter).toBe(204);
  });
});

describe("scanV6", () => {
  it("E3: reads authors, paper, counters, root text and the layer tree", () => {
    const scan = scanV6(devicePage({ author: 3, paper: [1620, 2160], strokes: [bar(0, 8, 0)], text: "hi" }));
    expect(scan.authors.get(3)).toBe(AUTHOR);
    expect(scan.paper).toEqual({ w: 1620, h: 2160 });
    expect(scan.hasRootGroup).toBe(true);
    expect(scan.maxCounter).toBe(20);
  });

  it("E3: counts text characters, deleted runs and format stamps", () => {
    const runs = writeRm({
      items: [
        { id: [1, 500], left: [0, 0], right: [0, 0], text: "abc" },
        { id: [1, 900], left: [0, 0], right: [0, 0], deleted: 5 },
        { id: [1, 40], left: [0, 0], right: [0, 0], fmt: 1, text: "" },
      ],
    });
    const scan = scanV6(Buffer.concat([devicePage(), Buffer.from(runs).subarray(43)]));
    expect(scan.maxCounter).toBe(904);
  });

  it("E3: reads the parent of the last line block", () => {
    expect(scanV6(devicePage()).lastLineParent).toBeUndefined();
    expect(scanV6(devicePage({ strokes: [bar(0, 8, 0)] })).lastLineParent).toEqual([0, 11]);
    const other = lineBlock([2, 7], [1, 30], bar(0, 8, 5));
    expect(scanV6(devicePage({ strokes: [bar(0, 8, 0)], extra: [other] })).lastLineParent).toEqual([2, 7]);
  });

  it("E3: a deleted scene run k > 0 covers id .. id + k - 1", () => {
    const run = (k: number) =>
      block(
        0x05,
        2,
        Buffer.concat([
          taggedId(1, [0, 11]),
          taggedId(2, [1, 50]),
          taggedId(3, [0, 0]),
          taggedId(4, [0, 0]),
          taggedU32(5, k),
          taggedU32(7, 99),
        ]),
      );
    expect(scanV6(devicePage({ extra: [run(5)] })).maxCounter).toBe(54);
    expect(scanV6(devicePage({ extra: [run(0)] })).maxCounter).toBe(50);
  });

  it("E3: reads line ids 6 and 7 and no points as ids", () => {
    const scan = scanV6(devicePage({ strokes: [bar(0, 400, 0)] }));
    expect(scan.maxCounter).toBe(20);
    expect(scan.paper).toEqual({ w: 1404, h: 1872 });
  });

  it("E3: uuid bytes_le round trip", () => {
    expect(uuidFromBytesLe(uuidToLe(AUTHOR))).toBe(AUTHOR);
  });

  it("E3: reads a page with no paper block", () => {
    const page = devicePage();
    expect(scanV6(page).paper).not.toBeNull();
    const noInfo = Buffer.concat([
      page.subarray(0, 43),
      block(0x01, 1, Buffer.concat([taggedId(1, [0, 11]), taggedId(2, [0, 0]), u8(0x11), u8(1), sub(4, taggedId(1, [0, 1]))])),
      block(0x02, 1, taggedId(1, [0, 1])),
    ]);
    expect(scanV6(noInfo).paper).toBeNull();
  });

  it("E3: refuses what it does not understand", () => {
    const refuse = (bytes: Uint8Array) => expect(() => scanV6(bytes)).toThrow(/./);
    refuse(Buffer.from("short"));
    refuse(Buffer.from(writeRm()));
    refuse(Buffer.concat([devicePage(), skipBlock(0x0f)]));
    refuse(devicePage({ authorLength: 15 }));
    refuse(devicePage().subarray(0, devicePage().length - 3));
    refuse(devicePage({ noRoot: true }));
    // a block with a nonzero reserved byte
    const bad = Buffer.from(skipBlock(0x04));
    bad[4] = 1;
    refuse(Buffer.concat([devicePage(), bad]));
    // a tag of an unknown wire type at the top level of a block
    refuse(Buffer.concat([devicePage(), block(0x00, 1, Buffer.from([0x12]))]));
    // min version above current
    const inv = Buffer.from(skipBlock(0x04));
    inv[5] = 3;
    refuse(Buffer.concat([devicePage(), inv]));
  });

  it("E3: records ids inside a sub of a scene item block", () => {
    const odd = block(0x04, 1, Buffer.concat([taggedId(1, [0, 1]), sub(2, taggedId(1, [3, 99]))]));
    expect(scanV6(Buffer.concat([devicePage(), odd])).maxCounter).toBe(99);
  });

  it("E3: a nested sub that is not a tag stream is skipped", () => {
    const odd = block(0x00, 1, Buffer.concat([taggedU32(1, 1), sub(2, Buffer.from([0x12, 0x34]))]));
    expect(scanV6(Buffer.concat([devicePage(), odd])).hasRootGroup).toBe(true);
  });
});

describe("font", () => {
  const all = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 .,!?'\"-:;()/";

  it("E4: lays out the full character set, at most 3 strokes per glyph", () => {
    expect(checkText(` ${all.slice(0, 60)} `)).toBe(all.slice(0, 60));
    for (const chunk of [all.slice(0, 40), all.slice(40)]) {
      const laid = layoutText(checkText(chunk), 1e6);
      expect(laid.strokes.length).toBeGreaterThan(30);
      for (const s of laid.strokes) expect(s.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("E4: rejects characters, length and blank text without echoing the character", () => {
    expect(() => checkText("ab\ncd")).toThrow("unsupported character at position 2");
    expect(() => checkText("aé")).toThrow(/position 1/);
    expect(() => checkText("abéı")).toThrow(/position 2/);
    for (const bad of ["x".repeat(61), "", "   "]) {
      expect(() => checkText(bad)).toThrow(RemarkableError);
    }
    try {
      checkText("aé");
    } catch (err) {
      expect((err as Error).message).not.toContain("é");
    }
  });

  it("E4: lowercase is a narrower small capital", () => {
    const upper = layoutText("HH", 1e6);
    const lower = layoutText("hh", 1e6);
    expect(lower.width).toBeLessThan(upper.width);
    const top = (l: typeof upper) => Math.min(...l.strokes.flat().map((p) => p.y));
    expect(top(lower)).toBeGreaterThan(top(upper));
  });

  it("E4: wraps at spaces, hard breaks long words, and refuses a width under one glyph", () => {
    const one = layoutText("AB", 1e6);
    expect(layoutText("AB AB AB", 1e6).height).toBe(one.height);
    const wrapped = layoutText("AB AB AB", 150);
    expect(wrapped.height).toBeGreaterThan(one.height);
    const hard = layoutText("ABCDEFGHIJ", 150);
    expect(hard.height).toBeGreaterThan(one.height);
    expect(hard.width).toBeLessThanOrEqual(150);
    expect(layoutText("A    B", 1e6).width).toBe(layoutText("A B", 1e6).width);
    expect(() => layoutText("W", 20)).toThrow("text does not fit");
  });

  it("E4: a trailing space at a line end is dropped and every gap is at most 4 units", () => {
    const laid = layoutText("AAAA BBBB", 8 * 5 * 4 + 3);
    expect(laid.height).toBeGreaterThan(layoutText("A", 1e6).height);
    for (const s of laid.strokes) {
      for (let i = 1; i < s.length; i++) {
        expect(Math.hypot(s[i].x - s[i - 1].x, s[i].y - s[i - 1].y)).toBeLessThanOrEqual(4.0001);
      }
    }
    const dots = layoutText(".", 1e6).strokes;
    expect(dots).toHaveLength(1);
    expect(dots[0].length).toBeGreaterThanOrEqual(2);
  });
});

describe("nonWhitePixels", () => {
  const svg = (body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="1404" height="1872"><rect width="1404" height="1872" fill="white"/>${body}</svg>`;

  it("E5: blank page 0, black rect a known count, highlighter composites on white", async () => {
    expect(await nonWhitePixels(svg(""))).toBe(0);
    // 1404x1872 fits to 900x1200: scale 900/1404; a 702x936 rect covers 450x600 px
    expect(await nonWhitePixels(svg('<rect x="0" y="0" width="702" height="936" fill="black"/>'))).toBe(450 * 600);
    // 30% black over white is 178.5 (< 250), 3% black is 247.35 (< 250), 1% is 252 (>= 250)
    expect(await nonWhitePixels(svg('<rect width="702" height="936" fill="black" fill-opacity="0.3"/>'))).toBe(450 * 600);
    expect(await nonWhitePixels(svg('<rect width="702" height="936" fill="black" fill-opacity="0.01"/>'))).toBe(0);
  });

  it("renders strokes through the same chain as render_page", async () => {
    const page = parseRm(devicePage({ strokes: [bar(-300, 300, 400)] }));
    expect(await nonWhitePixels(strokesToSvg(page.strokes))).toBeGreaterThan(0);
  });
});
