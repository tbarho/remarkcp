import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RmError, parseRm } from "@/lib/rm";
import { skipBlock, writeRm } from "./rm-write";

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

  it("extracts highlight text and color and skips stroke blocks", () => {
    const buf = writeRm({
      paragraphs: [{ text: "Note" }],
      highlights: [{ text: "marked", color: 3 }],
      extra: [skipBlock()],
    });
    expect(parseRm(buf)).toEqual({
      text: "Note",
      highlights: [{ text: "marked", color: "yellow" }],
    });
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
    expect(parseRm(writeRm())).toEqual({ text: "", highlights: [] });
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
