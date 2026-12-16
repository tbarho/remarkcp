import { describe, expect, it } from "vitest";
import { MAX_PNG_BASE64, decodePng, pngSize } from "@/lib/rm/image";
import { ihdrOnly, makePng } from "./make-png";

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
