import { describe, expect, it, vi } from "vitest";

const textSvg = (family: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100"><rect width="400" height="100" fill="white"/><text x="10" y="60" font-family="${family}" font-size="40" fill="black">Hello</text></svg>`;

describe("typed text fonts", () => {
  it("retries the font load after a failed read", async () => {
    const real =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    const readFile = vi
      .fn()
      .mockImplementation((path: string, ...rest: never[]) =>
        String(path).includes("LiberationSans-Regular") &&
        readFile.mock.calls.filter(([p]) => String(p).includes("Regular"))
          .length <= 2
          ? Promise.reject(
              readFile.mock.calls.filter(([p]) => String(p).includes("Regular"))
                .length === 1
                ? Object.assign(new Error("disk"), { code: "EIO" })
                : new TypeError("bad"),
            )
          : real.readFile(path, ...rest),
      );
    vi.doMock("node:fs/promises", () => ({ ...real, readFile }));
    vi.resetModules();
    const { nonWhitePixels } = await import("@/lib/rm/png");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // the failed load costs the typed text only: the ink still renders
    const inked = textSvg("Liberation Sans").replace(
      "</svg>",
      '<rect x="0" y="0" width="30" height="30" fill="black"/></svg>',
    );
    const first = await nonWhitePixels(inked);
    expect(first).toBeGreaterThan(200);
    expect(warn).toHaveBeenCalledWith("render: fonts unavailable", "EIO");
    // a failure without a code logs its name; the cache resets, so each render retries
    await nonWhitePixels(inked);
    expect(warn).toHaveBeenLastCalledWith(
      "render: fonts unavailable",
      "TypeError",
    );
    warn.mockRestore();
    expect(await nonWhitePixels(textSvg("Liberation Sans"))).toBeGreaterThan(
      200,
    );
    expect(await nonWhitePixels(inked)).toBeGreaterThan(first);
    // read once per process: a third render reads no font file again
    const reads = readFile.mock.calls.length;
    await nonWhitePixels(textSvg("Liberation Sans"));
    expect(readFile.mock.calls.length).toBe(reads);
    vi.doUnmock("node:fs/promises");
  });
});
