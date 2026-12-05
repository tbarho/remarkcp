import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RmError, parseRm, strokesToSvg } from "@/lib/rm";
import { svgToPng } from "@/lib/rm/png";
import { pngPixels } from "./png-pixels";
import {
  skipBlock,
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
      `"<svg xmlns="http://www.w3.org/2000/svg" width="1404" height="1872" viewBox="-702 0 1404 1872"><rect x="-702" y="0" width="1404" height="1872" fill="white"/><polyline points="0.0,100.0 50.0,150.0" fill="none" stroke="black" stroke-width="2" stroke-opacity="1" stroke-linecap="round" stroke-linejoin="round"/></svg>"`,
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
    expect(parseRm(writeRm())).toEqual({ text: "", highlights: [], strokes: [] });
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
    expect(parseRm(writeLegacyRm(5, []))).toEqual({ text: "", highlights: [], strokes: [] });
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
