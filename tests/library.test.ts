import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRemarkableClient } from "@/lib/remarkable";
import { openLibrary } from "@/lib/remarkable/library";
import { fakeCloud } from "./fake-cloud";

let cloud: ReturnType<typeof fakeCloud>;
const gets = () => cloud.requests.filter((r) => r.method === "GET").length;

beforeEach(() => {
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  cloud = fakeCloud([
    { id: "a", meta: { visibleName: "A", type: "CollectionType", parent: "" } },
    { id: "gone", meta: { visibleName: "G", type: "DocumentType", parent: "", deleted: true } },
    { id: "bad", meta: "{not json" },
  ]);
});

afterEach(() => {
  delete process.env.REMARKABLE_TOKEN;
  resetRemarkableClient();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("openLibrary", () => {
  it("makes no request until asked, then reads the root index once and each document once", async () => {
    const load = openLibrary();
    expect(cloud.requests).toHaveLength(0);
    expect(await load("a")).toMatchObject({ id: "a", name: "A", type: "CollectionType", parent: "" });
    const afterFirst = gets();
    expect(await load("a")).toMatchObject({ id: "a" });
    expect(gets()).toBe(afterFirst);
    expect(await load("nope")).toBeNull();
    expect(gets()).toBe(afterFirst);
  });

  it("gives null for deleted and unreadable documents", async () => {
    const load = openLibrary();
    expect(await load("gone")).toBeNull();
    expect(await load("bad")).toBeNull();
    expect(await load("")).toBeNull();
  });
});
