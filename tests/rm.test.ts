import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RmError, parseRm, penStyle, strokesToSvg, type RmText } from "@/lib/rm";
import { svgToPng } from "@/lib/rm/png";
import { devicePage } from "./device-page";
import { pngPixels } from "./png-pixels";
import {
  badTagLine,
  emptyRootText,
  longVaruintLine,
  skipBlock,
  textFrame,
  writeGlyph,
  writeLegacyRm,
  writeLine,
  writeLineClaimedPoints,
  writeRm,
} from "./rm-write";

describe("parseRm", () => {
  it("extracts typed text with heading, bold, empty, and bullet styles", () => {
    const buf = writeRm({
      paragraphs: [
        { text: "Title", style: 2 },
        { text: "Bold", style: 3 },
        { text: "", style: 1 },
        { text: "Item", style: 4 },
        { text: "Plain", style: 1 },
      ],
    });
    expect(parseRm(buf)).toEqual({
      text: "# Title\n**Bold**\n\n- Item\nPlain",
      highlights: [],
      strokes: [],
      rootText: {
        x: -468,
        y: 234,
        width: 936,
        paragraphs: [
          { style: 2, text: "Title" },
          { style: 3, text: "Bold" },
          { style: 1, text: "" },
          { style: 4, text: "Item" },
          { style: 1, text: "Plain" },
        ],
      },
    });
  });

  it("orders concurrent CRDT inserts as A12_Z", () => {
    const end: [number, number] = [0, 0];
    const a: [number, number] = [1, 1];
    const z: [number, number] = [1, 2];
    const u: [number, number] = [1, 3];
    expect(
      parseRm(
        writeRm({
          items: [
            { id: a, left: end, right: end, text: "A" },
            { id: z, left: a, right: end, text: "Z" },
            { id: u, left: a, right: z, text: "_" },
            { id: [2, 1], left: a, right: z, text: "12" },
          ],
        }),
      ).text,
    ).toBe("A12_Z");
  });

  it("inserts into the middle of an earlier run", () => {
    const end: [number, number] = [0, 0];
    const run: [number, number] = [1, 50];
    expect(
      parseRm(
        writeRm({
          items: [
            { id: run, left: end, right: end, text: "AC" },
            { id: [2, 1], left: run, right: [1, 51], text: "B" },
          ],
        }),
      ).text,
    ).toBe("ABC");
  });

  it("rejects a max u32 deleted_length without expanding it", () => {
    expect(() =>
      parseRm(
        writeRm({
          items: [
            { id: [1, 1], left: [0, 0], right: [0, 0], deleted: 0xffffffff },
          ],
        }),
      ),
    ).toThrow(RmError);
  }, 1000);

  it("anchors inserts next to deleted characters", () => {
    const end: [number, number] = [0, 0];
    const a: [number, number] = [1, 1];
    const x: [number, number] = [1, 2];
    const c: [number, number] = [1, 3];
    expect(
      parseRm(
        writeRm({
          items: [
            { id: a, left: end, right: end, text: "A" },
            { id: x, left: a, right: end, deleted: 1 },
            { id: c, left: x, right: end, text: "C" },
            { id: [2, 1], left: x, right: c, text: "B" },
          ],
        }),
      ).text,
    ).toBe("ABC");
  });

  it("extracts highlight text and color and skips unknown blocks", () => {
    const buf = writeRm({
      paragraphs: [{ text: "Note" }],
      highlights: [{ text: "marked", color: 3 }],
      extra: [skipBlock()],
    });
    expect(parseRm(buf)).toEqual({
      text: "Note",
      highlights: [{ text: "marked", color: "yellow" }],
      strokes: [],
      rootText: { x: -468, y: 234, width: 936, paragraphs: [{ style: 1, text: "Note" }] },
    });
  });

  it("decodes v2 stroke points and maps eraser and deleted items", () => {
    const buf = writeRm({
      extra: [
        writeLine({
          tool: 4,
          color: 0,
          thickness: 2,
          points: [
            { x: 10, y: 20, speed: 1, width: 8, direction: 3, pressure: 4 },
            { x: 30, y: 40, speed: 5, width: 8, direction: 6, pressure: 7 },
          ],
        }),
        writeLine({
          tool: 6,
          color: 0,
          points: [{ x: 1, y: 2, width: 16 }],
        }),
        writeLine({
          tool: 8,
          color: 0,
          points: [{ x: 1, y: 2, width: 16 }],
        }),
        writeLine({
          tool: 4,
          color: 0,
          points: [{ x: 9, y: 9 }],
          deleted: 1,
        }),
      ],
    });
    expect(parseRm(buf).strokes).toEqual([
      {
        tool: 4,
        color: "black",
        thickness: 2,
        points: [
          { x: 10, y: 20, speed: 1, direction: 3, width: 8, pressure: 4 },
          { x: 30, y: 40, speed: 5, direction: 6, width: 8, pressure: 7 },
        ],
      },
      {
        tool: 6,
        color: "white",
        thickness: 1,
        points: [
          { x: 1, y: 2, speed: 0, direction: 0, width: 16, pressure: 0 },
        ],
      },
    ]);
  });

  it("rejects a stroke whose point count exceeds the cap", () => {
    expect(() =>
      parseRm(writeRm({ extra: [writeLineClaimedPoints(2_000_001)] })),
    ).toThrow("too-many-points");
  }, 1000);

  it("decodes v1 24-byte stroke points", () => {
    expect(
      parseRm(
        writeRm({
          extra: [
            writeLine({
              tool: 2,
              color: 0,
              version: 1,
              points: [
                { x: 10, y: 20, speed: 4, width: 8, direction: 0, pressure: 255 },
              ],
            }),
          ],
        }),
      ).strokes,
    ).toEqual([
      {
        tool: 2,
        color: "black",
        thickness: 1,
        points: [
          { x: 10, y: 20, speed: 4, direction: 0, width: 8, pressure: 255 },
        ],
      },
    ]);
  });

  it("rejects a page whose stroke count exceeds the render budget", () => {
    const p = { x: 0, y: 0, speed: 0, direction: 0, width: 8, pressure: 0 };
    expect(() =>
      strokesToSvg([
        { tool: 2, color: "black", thickness: 1, points: new Array(200_001).fill(p) },
      ]),
    ).toThrow("too-large");
  });

  it("snapshots svg for a tiny page", () => {
    const buf = writeRm({
      extra: [
        writeLine({
          tool: 2,
          color: 0,
          points: [
            { x: 0, y: 100, width: 8 },
            { x: 50, y: 150, width: 8 },
          ],
        }),
      ],
    });
    expect(strokesToSvg(parseRm(buf).strokes)).toMatchInlineSnapshot(
      `"<svg xmlns="http://www.w3.org/2000/svg" width="1404" height="1872" viewBox="-702 0 1404 1872"><rect x="-702" y="0" width="1404" height="1872" fill="white"/><polyline points="0.0,100.0 50.0,150.0" fill="none" stroke="black" stroke-width="2.5" stroke-opacity="1" stroke-linecap="round" stroke-linejoin="round"/></svg>"`,
    );
  });

  it("reports highlight color 9 as hex from the RGBA tag", () => {
    expect(
      parseRm(
        writeRm({
          highlights: [{ text: "hi", color: 9, rgba: [18, 52, 86, 255] }],
        }),
      ).highlights,
    ).toEqual([{ text: "hi", color: "#123456" }]);
  });

  it("rejects a block header with a nonzero unknown byte or min > current", () => {
    const head = Buffer.from("reMarkable .lines file, version=6          ");
    const unknown = Buffer.from([0, 0, 0, 0, 1, 0, 1, 7]);
    const versions = Buffer.from([0, 0, 0, 0, 0, 2, 1, 7]);
    expect(() => parseRm(Buffer.concat([head, unknown]))).toThrow(RmError);
    expect(() => parseRm(Buffer.concat([head, versions]))).toThrow(RmError);
  });

  it("parses a header-only file as empty", () => {
    expect(parseRm(writeRm())).toEqual({ text: "", highlights: [], strokes: [], rootText: null });
  });

  it("throws on truncated buffers and random bytes", () => {
    const full = writeRm({
      paragraphs: [{ text: "Hello", style: 2 }],
      highlights: [{ text: "hi", color: 4 }],
      extra: [skipBlock()],
    });
    expect(() => parseRm(new Uint8Array())).toThrow(RmError);
    expect(() => parseRm(full.subarray(0, 10))).toThrow(RmError);
    expect(() => parseRm(full.subarray(0, 47))).toThrow(RmError);
    const size =
      full[43]! | (full[44]! << 8) | (full[45]! << 16) | (full[46]! << 24);
    expect(() => parseRm(full.subarray(0, 43 + 8 + Math.floor(size / 2)))).toThrow(
      RmError,
    );
    expect(() => parseRm(Buffer.from("not a remarkable file!!!!"))).toThrow(
      RmError,
    );
    for (let i = 0; i < 40; i++) {
      const buf = randomBytes(8 + (i % 80));
      if (buf.toString("utf8").startsWith("reMarkable")) continue;
      expect(() => parseRm(buf)).toThrow(RmError);
    }
  });
});

describe("parseRm v3/v5", () => {
  const box = [
    { x: 100, y: 100, speed: 4, direction: 0, width: 8, pressure: 255 },
    { x: 300, y: 100, width: 8 },
    { x: 300, y: 300, width: 8 },
    { x: 100, y: 300, width: 8 },
    { x: 100, y: 100, width: 8 },
  ];

  it.each([3, 5] as const)("parses v%i layers and strokes into v6 x space", (version) => {
    const page = parseRm(
      writeLegacyRm(version, [
        [
          { tool: 15, color: 1, width: 2, points: box.slice(0, 2) },
          { tool: 6, color: 0, points: [{ x: 702, y: 5 }] },
        ],
        [
          { tool: 8, color: 0, points: [{ x: 0, y: 0 }] },
          { tool: 17, color: 42, width: 1.5, points: [] },
        ],
      ]),
    );
    expect(page).toEqual({
      text: "",
      highlights: [],
      rootText: null,
      strokes: [
        {
          tool: 15,
          color: "grey",
          thickness: 2,
          points: [
            { x: -602, y: 100, speed: 4, direction: 0, width: 8, pressure: 255 },
            { x: -402, y: 100, speed: 0, direction: 0, width: 8, pressure: 0 },
          ],
        },
        {
          tool: 6,
          color: "white",
          thickness: 2,
          points: [{ x: 0, y: 5, speed: 0, direction: 0, width: 8, pressure: 0 }],
        },
        { tool: 17, color: "unknown", thickness: 1.5, points: [] },
      ],
    });
  });

  it("parses a v5 page with no layers as empty", () => {
    expect(parseRm(writeLegacyRm(5, []))).toEqual({ text: "", highlights: [], strokes: [], rootText: null });
  });

  it("renders v5 ink where it was drawn, not shifted half a page", async () => {
    const strokes = parseRm(writeLegacyRm(5, [[{ tool: 2, color: 0, width: 2, points: box }]])).strokes;
    const img = pngPixels(await svgToPng(strokesToSvg(strokes)));
    expect([img.width, img.height]).toEqual([900, 1200]);
    // device (100..300, 100..300) scales by 1200/1872 to about (64..192, 64..192)
    expect(img.dark(60, 60, 70, 200)).toBeGreaterThan(50);
    expect(img.dark(185, 60, 200, 200)).toBeGreaterThan(50);
    expect(img.dark(200, 0, 900, 1200)).toBe(0);
    expect(img.dark(0, 200, 900, 1200)).toBe(0);
  });

  it("renders a one-point stroke as a dot", async () => {
    const dot = [{ x: 200, y: 200, speed: 0, direction: 0, width: 8, pressure: 0 }];
    const strokes = parseRm(writeLegacyRm(5, [[{ tool: 2, color: 0, width: 2, points: dot }]])).strokes;
    const img = pngPixels(await svgToPng(strokesToSvg(strokes)));
    // device (200, 200) scales to about (128, 128)
    expect(img.dark(120, 120, 136, 136)).toBeGreaterThan(0);
    expect(img.dark(0, 0, 900, 1200)).toBe(img.dark(120, 120, 136, 136));
  });

  it.each([
    ["header only", (b: Uint8Array) => b.subarray(0, 43)],
    ["truncated stroke header", (b: Uint8Array) => b.subarray(0, 43 + 4 + 4 + 10)],
    ["truncated points", (b: Uint8Array) => b.subarray(0, b.length - 1)],
    ["trailing bytes", (b: Uint8Array) => Buffer.concat([b, Buffer.from([0])])],
  ])("rejects malformed v5: %s", (_, cut) => {
    const good = writeLegacyRm(5, [[{ tool: 2, color: 0, points: box }]]);
    expect(() => parseRm(cut(good))).toThrow(RmError);
  });

  it("rejects a v5 point count that overruns the buffer without allocating", () => {
    expect(() =>
      parseRm(writeLegacyRm(5, [[{ tool: 2, color: 0, points: box, count: 0x0fffffff / 24 }]])),
    ).toThrow(RmError);
  });

  it("rejects v5 strokes whose total points exceed the cap", () => {
    expect(() =>
      parseRm(writeLegacyRm(5, [[{ tool: 2, color: 0, points: [], count: 2_000_001 }]])),
    ).toThrow("too-many-points");
  });

  it("rejects v3/v5 bodies read with the other layout and unknown versions", () => {
    const v5 = Buffer.from(writeLegacyRm(5, [[{ tool: 2, color: 0, points: box }]]));
    v5.write("3", 32);
    expect(() => parseRm(v5)).toThrow(RmError);
    const v4 = Buffer.from(writeLegacyRm(5, []));
    v4.write("4", 32);
    expect(() => parseRm(v4)).toThrow(RmError);
    const unpadded = Buffer.from(writeLegacyRm(5, []));
    unpadded.write("x", 42);
    expect(() => parseRm(unpadded)).toThrow(RmError);
  });
});

describe("parseRm v6 edge cases", () => {
  const end: [number, number] = [0, 0];

  it("keeps only complete highlights and maps unknown colors", () => {
    const buf = writeRm({
      extra: [
        writeGlyph({ text: "gone", deleted: true }),
        writeGlyph({ text: "novalue", noValue: true }),
        writeGlyph({ text: "kind", kind: 2 }),
        writeGlyph({ text: "nocolor", noColor: true }),
        writeGlyph({ text: "notext", noText: true }),
        writeGlyph({ text: "" }),
        writeGlyph({ text: "odd", color: 42 }),
      ],
    });
    expect(parseRm(buf).highlights).toEqual([{ text: "odd", color: "unknown" }]);
  });

  it("maps line colors, optional ids, and skips non-line values", () => {
    const pt = { x: 1, y: 2, width: 8 };
    const buf = writeRm({
      extra: [
        writeLine({ tool: 2, color: 0, kind: 4, points: [pt] }),
        writeLine({ tool: 2, color: 42, ids: [], points: [pt] }),
        writeLine({ tool: 2, color: 9, ids: [6, 7], rgba: 0xff123456, points: [pt] }),
        writeLine({ tool: 2, color: 9, ids: [7], points: [pt] }),
      ],
    });
    expect(parseRm(buf).strokes.map((s) => s.color)).toEqual(["unknown", "#123456", "yellow"]);
  });

  it.each([
    ["an unknown point version", writeLine({ tool: 2, color: 0, version: 3, points: [{ x: 1, y: 2 }] })],
    ["a partial point", writeLine({ tool: 2, color: 0, pad: 1, points: [{ x: 1, y: 2 }] })],
    ["an unexpected tag", badTagLine()],
    ["a varuint longer than 8 bytes", longVaruintLine()],
  ])("rejects a line block with %s", (_, line) => {
    expect(() => parseRm(writeRm({ extra: [line] }))).toThrow(RmError);
  });

  it("renders checkbox and numbered styles and joins text blocks", () => {
    const first = writeRm({
      paragraphs: [
        { text: "todo", style: 6 },
        { text: "done", style: 7 },
        { text: "n", style: 10 },
      ],
    });
    const second = writeRm({ paragraphs: [{ text: "two" }] }).subarray(43);
    expect(parseRm(Buffer.concat([first, second])).text).toBe("- [ ] todo\n- [x] done\n1. n\ntwo");
  });

  it("parses a text block with no items as empty text", () => {
    expect(parseRm(writeRm({ extra: [emptyRootText()] })).text).toBe("");
  });

  it("expands multi-character deletions and skips empty and formatted items", () => {
    const a: [number, number] = [1, 1];
    expect(
      parseRm(
        writeRm({
          items: [
            { id: a, left: end, right: end, text: "A" },
            { id: [1, 2], left: a, right: end, deleted: 2 },
            { id: [1, 4], left: [1, 3], right: end },
            { id: [1, 5], left: [1, 4], right: end, text: "fmt", fmt: 5 },
            { id: [1, 9], left: [1, 5], right: end, text: "C" },
          ],
        }),
      ).text,
    ).toBe("AC");
  });

  it("orders concurrent inserts from one author by sequence", () => {
    expect(
      parseRm(
        writeRm({
          items: [
            { id: [1, 1], left: end, right: end, text: "A" },
            { id: [1, 5], left: end, right: end, text: "B" },
            { id: [1, 3], left: end, right: end, text: "C" },
          ],
        }),
      ).text,
    ).toBe("ACB");
  });

  it("unstyled paragraphs and a trailing newline render as plain lines", () => {
    expect(parseRm(writeRm({ items: [{ id: [1, 1], left: end, right: end, text: "A\nB\n" }] })).text).toBe(
      "A\nB",
    );
  });

  it("rejects cyclic text anchors and text over the expansion cap", () => {
    expect(() =>
      parseRm(
        writeRm({
          items: [
            { id: [1, 1], left: [1, 2], right: end, text: "A" },
            { id: [1, 2], left: [1, 1], right: end, text: "B" },
          ],
        }),
      ),
    ).toThrow(RmError);
    expect(() =>
      parseRm(writeRm({ items: [{ id: [1, 1], left: end, right: end, text: "a".repeat(1_000_001) }] })),
    ).toThrow(RmError);
  });
});

describe("strokesToSvg pen styles", () => {
  const p = { x: 0, y: 0, speed: 0, direction: 0, width: 8, pressure: 0 };
  const style = (tool: number, thickness = 1, points = [p]) =>
    strokesToSvg([{ tool, color: "black", thickness, points }]).match(
      /stroke="([^"]+)" stroke-width="([^"]+)" stroke-opacity="([^"]+)"/,
    )?.slice(1) ?? null;

  it.each([
    [4, ["black", "1.8", "1"]],
    [17, ["black", "1.8", "1"]],
    [5, ["black", "15", "0.3"]],
    [18, ["black", "15", "0.3"]],
    [1, ["black", "1.12", "0.3"]],
    [14, ["black", "1.12", "0.3"]],
    [7, ["black", "1", "0.7"]],
    [13, ["black", "1", "0.7"]],
    [3, ["black", "2", "1"]],
    [16, ["black", "2", "1"]],
    [6, ["white", "2", "1"]],
    [23, ["black", "12", "0.1"]],
    [2, ["black", "2.5", "1"]],
    [15, ["black", "2.5", "1"]],
    [0, ["black", "1.4", "1"]],
    [12, ["black", "1.4", "1"]],
    [21, ["black", "2", "1"]],
    [99, ["black", "2", "1"]],
  ])("tool %i draws as [color, width, opacity] %j", (tool, want) => {
    expect(style(tool)).toEqual(want);
  });

  // w 4, pressure 90 / 255, speed 10, tilt 0.7885, thickness 2
  const busy = { x: 0, y: 0, speed: 40, direction: 32, width: 16, pressure: 90 };
  it.each([
    [17, 3.6],
    [15, 4.75294],
    [3, 3.68461],
    [21, 5.17522],
    [0, 3.76756],
    [14, 4.77602],
    [18, 15],
    [7, 4],
    [6, 4],
    [23, 12],
  ])("tool %i at a busy point is %f wide", (tool, width) => {
    expect(penStyle({ tool, color: "black", thickness: 2, points: [busy] })!.width).toBeCloseTo(width, 4);
  });

  it("averages the width over the points", () => {
    const wide = { ...p, width: 16 };
    expect(penStyle({ tool: 3, color: "black", thickness: 1, points: [p, wide] })!.width).toBe(3);
    expect(penStyle({ tool: 18, color: "black", thickness: 1, points: [{ ...p, width: 120 }, { ...p, width: 120 }] })!.width).toBe(30);
  });

  it("keeps a pencil stroke visible with a negative direction or a NaN point", () => {
    const neg = penStyle({ tool: 14, color: "black", thickness: 2, points: [{ ...busy, direction: -32 }] })!;
    expect(neg.width).toBeCloseTo(4.77602, 4);
    const mixed = penStyle({ tool: 14, color: "black", thickness: 2, points: [busy, { ...busy, pressure: NaN }] })!;
    expect(mixed.width).toBeCloseTo(4.77602, 4);
  });

  it("caps pencil width at 10 times the thickness and keeps opacity from pressure", () => {
    expect(penStyle({ tool: 14, color: "black", thickness: 1, points: [{ ...p, width: 400 }] })!.width).toBe(10);
    const hard = penStyle({ tool: 14, color: "black", thickness: 1, points: [{ ...p, pressure: 255 }] })!;
    expect(hard.opacity).toBeCloseTo(0.9, 6);
  });

  it("floors zero and negative width to 1 and skips erase-area, non-finite widths and points", () => {
    expect(style(4, 0)).toEqual(["black", "1", "1"]);
    expect(style(3, 1, [{ ...p, width: 0 }])).toEqual(["black", "1", "1"]);
    expect(style(8)).toBeNull();
    expect(style(4, Number.NaN)).toBeNull();
    expect(style(2, 1, [{ ...p, x: Number.NaN }])).toBeNull();
  });

  it("draws a device fineliner stroke (point width 16, thickness 2) at 3.6, not 14.4", () => {
    const svg = strokesToSvg(parseRm(devicePage({ strokes: [[{ x: 0, y: 100 }, { x: 50, y: 100 }]] })).strokes);
    expect(svg).toContain('stroke-width="3.6"');
    expect(svg).not.toContain("14.4");
  });
});

describe("strokesToSvg margin on small PDF pages", () => {
  const ink = (x: number, y: number) => ({
    tool: 2,
    color: "black",
    thickness: 1,
    points: [{ x, y, speed: 0, direction: 0, width: 8, pressure: 0 }],
  });
  const page = { width: 314, height: 314, href: "data:image/png;base64,AA==" };
  const box = (svg: string) => /viewBox="(\S+) (\S+) (\S+) (\S+)"/.exec(svg)!.slice(1).map(Number);

  it("keeps ink within the device frame around the page, clips beyond it", () => {
    const [x, y, w, h] = box(strokesToSvg([ink(1300, 1800)], page));
    expect(x + w).toBeGreaterThan(1300);
    expect(y + h).toBeGreaterThan(1800);
    const [fx, fy, fw, fh] = box(strokesToSvg([ink(1e7, 1e7)], page));
    expect([fx + fw, fy + fh]).toEqual([1404, 3744]);
    expect(box(strokesToSvg([ink(-1e7, -1e7)], page)).slice(0, 2)).toEqual([-1404, -1872]);
  });
});

describe("penStyle with no finite point", () => {
  it("falls to a zero mean, not NaN", () => {
    const pt = { x: 0, y: 0, speed: NaN, direction: NaN, width: NaN, pressure: NaN };
    const w = penStyle({ tool: 2, color: "black", thickness: 1, points: [pt] })!.width;
    expect(Number.isNaN(w)).toBe(false);
  });
});

describe("parseRm rootText", () => {
  it("reads the tablet's position and width, with defaults when the block has none", () => {
    const framed = parseRm(writeRm({ paragraphs: [{ text: "Hi" }], frame: textFrame(-100.5, 300, 700) })).rootText;
    expect(framed).toEqual({ x: -100.5, y: 300, width: 700, paragraphs: [{ style: 1, text: "Hi" }] });
    const noWidth = parseRm(writeRm({ paragraphs: [{ text: "Hi" }], frame: textFrame(5, 6) })).rootText;
    expect(noWidth).toMatchObject({ x: 5, y: 6, width: 936 });
    const bare = parseRm(writeRm({ paragraphs: [{ text: "Hi" }] })).rootText;
    expect(bare).toMatchObject({ x: -468, y: 234, width: 936 });
  });

  it("falls back to the default frame for a non-finite position or an out-of-range width", () => {
    const read = (x: number, y: number, width: number) =>
      parseRm(writeRm({ paragraphs: [{ text: "Hi" }], frame: textFrame(x, y, width) })).rootText;
    expect(read(NaN, NaN, 1e9)).toMatchObject({ x: -468, y: 234, width: 936 });
    expect(read(Infinity, 1, Infinity)).toMatchObject({ x: -468, y: 1, width: 936 });
    expect(read(1, 2, NaN)).toMatchObject({ x: 1, y: 2, width: 936 });
    expect(read(1, 2, -5)).toMatchObject({ width: 936 });
    expect(read(1, 2, 2808)).toMatchObject({ width: 2808 });
  });

  it("keeps each paragraph's style, empty paragraphs, and drops deleted characters", () => {
    const styles = [0, 1, 2, 3, 4, 5, 6, 7, 10];
    const page = parseRm(writeRm({ paragraphs: [...styles.map((style) => ({ text: `p${style}`, style })), { text: "" }] }));
    expect(page.rootText!.paragraphs).toEqual([...styles.map((style) => ({ style, text: `p${style}` })), { style: 1, text: "" }]);
    // the .text output keeps dropping the empty final paragraph
    expect(page.text.endsWith("1. p10")).toBe(true);
    const end: [number, number] = [0, 0];
    const gone = parseRm(
      writeRm({
        items: [
          { id: [1, 1], left: end, right: end, text: "ab" },
          { id: [1, 3], left: [1, 2], right: end, deleted: 2 },
        ],
      }),
    );
    expect(gone.rootText!.paragraphs).toEqual([{ style: 1, text: "ab" }]);
  });

  it("is an empty paragraph for a block with no items, and null without a block", () => {
    expect(parseRm(Buffer.concat([writeRm(), emptyRootText()])).rootText!.paragraphs).toEqual([{ style: 1, text: "" }]);
    expect(parseRm(writeRm()).rootText).toBeNull();
  });

  it("takes the last block's frame and paragraphs when there are two, and joins their text", () => {
    const first = writeRm({ paragraphs: [{ text: "A" }], frame: textFrame(1, 2, 3) });
    const second = writeRm({ paragraphs: [{ text: "B" }], frame: textFrame(5, 6) }).subarray(43);
    const page = parseRm(Buffer.concat([first, second]));
    expect(page.text).toBe("A\nB");
    expect(page.rootText).toEqual({ x: 5, y: 6, width: 936, paragraphs: [{ style: 1, text: "B" }] });
  });
});

describe("strokesToSvg typed text", () => {
  const text = (t: string, over: Partial<RmText> = {}): RmText => ({
    x: -468,
    y: 234,
    width: 936,
    paragraphs: [{ style: 1, text: t }],
    ...over,
  });
  const ink = { tool: 2, color: "black", thickness: 1, points: [{ x: 0, y: 0, speed: 0, direction: 0, width: 8, pressure: 0 }] };

  it("draws one text element per line, under the strokes", () => {
    const svg = strokesToSvg([ink], undefined, text("Hello"));
    expect(svg).toContain(
      '<text x="-468.0" y="216.0" font-family="Liberation Sans" font-size="21.97" font-weight="400" fill="black" xml:space="preserve">Hello</text>',
    );
    expect(svg.indexOf("<text")).toBeLessThan(svg.indexOf("<polyline"));
    expect(strokesToSvg([ink], undefined, null)).not.toContain("<text");
  });

  it("draws headings bold and larger", () => {
    const svg = strokesToSvg([], undefined, text("T", { paragraphs: [{ style: 2, text: "T" }] }));
    expect(svg).toContain('y="296.0" font-family="Liberation Sans" font-size="43.94" font-weight="700"');
  });

  it("escapes markup and drops characters XML 1.0 forbids", () => {
    const svg = strokesToSvg([], undefined, text('a<b>&"c"\u0001\u000b\ufffe\ud800x\udc00y\u{1F600}'));
    expect(svg).toContain(">a&lt;b&gt;&amp;&quot;c&quot;xy\u{1F600}</text>");
  });

  it("grows the canvas of a PDF page to the text, like ink", () => {
    const page = { width: 200, height: 200, href: "data:x" };
    const viewBox = (svg: string) => svg.match(/viewBox="([^"]+)"/)![1].split(" ").map(Number);
    const below = viewBox(strokesToSvg([], page, text("low", { x: -90, y: 400 })));
    expect(below[1] + below[3]).toBeGreaterThan(380);
    const above = viewBox(strokesToSvg([], page, text("high", { x: -90, y: -300 })));
    expect(above[1]).toBeLessThan(-300);
    const right = viewBox(strokesToSvg([], page, text("w".repeat(30), { x: 50, y: 100 })));
    expect(right[0] + right[2]).toBeGreaterThan(300);
    // no text on a PDF page: just the page
    expect(viewBox(strokesToSvg([], page, null))).toEqual([-100, 0, 200, 200]);
  });
});
