import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderPage, resetRemarkableClient } from "@/lib/remarkable";
import { PAGE1, bar, devicePage, notebook } from "./device-page";
import { fakeCloud } from "./fake-cloud";
import { pngPixels } from "./png-pixels";

beforeEach(() => {
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  resetRemarkableClient();
});

afterEach(() => {
  resetRemarkableClient();
  delete process.env.REMARKABLE_TOKEN;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function dark(page: Uint8Array): Promise<number> {
  fakeCloud([notebook({ pages: { [PAGE1]: page } })]);
  const { png } = await renderPage(notebook().id, 1);
  const img = pngPixels(png);
  return img.dark(0, 0, img.width, img.height);
}

describe("render_page typed text", () => {
  it("draws typed text on the page", async () => {
    expect(await dark(devicePage())).toBe(0);
    expect(await dark(devicePage({ text: "Hello world" }))).toBeGreaterThan(100);
  });

  it("draws typed text and ink together", async () => {
    const ink = await dark(devicePage({ strokes: [bar(-300, -100, 1200)] }));
    expect(await dark(devicePage({ strokes: [bar(-300, -100, 1200)], text: "Hello world" }))).toBeGreaterThan(ink);
  });
});
