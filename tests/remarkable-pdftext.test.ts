import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readDocument, resetRemarkableClient } from "@/lib/remarkable";
import { fakeCloud } from "./fake-cloud";

const items = vi.hoisted(() => ({ list: [] as unknown[], fail: false }));

// pdf.js text items include marked-content markers without `str`; stub the parser to feed odd shapes
vi.mock("unpdf", () => ({
  getDocumentProxy: async () => ({
    numPages: 1,
    loadingTask: { destroy: async () => {} },
    getPage: async () => ({
      getTextContent: async () => {
        if (items.fail) throw new Error("bad page");
        return { items: items.list };
      },
    }),
  }),
}));

const ID = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  resetRemarkableClient();
});

afterEach(() => {
  resetRemarkableClient();
  delete process.env.REMARKABLE_TOKEN;
  vi.unstubAllGlobals();
});

const seed = () =>
  fakeCloud([
    {
      id: ID,
      meta: { visibleName: "Doc", type: "DocumentType", parent: "" },
      files: { [`${ID}.pdf`]: "stub", [`${ID}.content`]: JSON.stringify({ pages: ["p1"] }) },
    },
  ]);

it("joins PDF text items, skipping markers and non-string items, honouring line ends", async () => {
  items.list = [null, "x", { type: "beginMarkedContent" }, { str: 5 }, { str: "Hello", hasEOL: true }, { str: "World" }, { str: " " }];
  seed();
  const out = await readDocument(ID);
  expect(out.pages).toEqual([{ page: 1, text: "Hello\nWorld", highlights: [] }]);
});

it("fails as unavailable when a PDF page's text cannot be read", async () => {
  items.fail = true;
  seed();
  await expect(readDocument(ID)).rejects.toMatchObject({ code: "unavailable", message: "unavailable" });
  items.fail = false;
});
