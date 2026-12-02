import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RmError, parseRm } from "@/lib/rm";
import { skipBlock, writeRm } from "./rm-write";

describe("parseRm", () => {
  it("extracts typed text with heading and bullet styles", () => {
    const buf = writeRm({
      paragraphs: [
        { text: "Title", style: 2 },
        { text: "Item", style: 4 },
        { text: "Plain", style: 1 },
      ],
    });
    expect(parseRm(buf)).toEqual({
      text: "# Title\n- Item\nPlain",
      highlights: [],
    });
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
