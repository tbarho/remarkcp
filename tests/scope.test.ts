import { describe, expect, it } from "vitest";
import { inScopeIds, isInScope, scopedDocs } from "@/lib/scope";
import type { Document } from "@/lib/remarkable";

const doc = (id: string, parent: string, type = "DocumentType"): Document => ({
  id,
  hash: "",
  name: id,
  type,
  parent,
  lastModified: null,
  fileType: "notebook",
  files: [],
});
const folder = (id: string, parent: string) => doc(id, parent, "CollectionType");
const scope = (notebooks: string[], folders: string[]) => ({ notebooks, folders, allowWrites: false, allowAppend: false, appendNotebooks: [] });

const docs = [
  folder("hidden", ""),
  folder("f", "hidden"),
  folder("sub", "f"),
  doc("d1", "f"),
  doc("d2", "sub"),
  doc("d3", "hidden"),
  doc("d4", ""),
  doc("gone", "trash"),
  doc("gone-in-f", "f"),
  folder("loop-a", "loop-b"),
  folder("loop-b", "loop-a"),
];

describe("scope", () => {
  it("covers listed notebooks and everything under listed folders, never trash or cycles", () => {
    expect([...inScopeIds(docs, scope(["d4", "gone"], ["f"]))].sort()).toEqual(
      ["d1", "d2", "d4", "f", "gone-in-f", "sub"],
    );
  });

  it("picks up a document added to a folder later", () => {
    const later = [...docs, doc("new", "sub")];
    expect(inScopeIds(docs, scope([], ["f"])).has("new")).toBe(false);
    expect(inScopeIds(later, scope([], ["f"])).has("new")).toBe(true);
  });

  it("re-parents scope roots to the top and keeps nesting inside the scope", () => {
    const view = scopedDocs(docs, scope(["d1"], ["f"]));
    const parents = Object.fromEntries(view.map((d) => [d.id, d.parent]));
    expect(parents).toEqual({ f: "", sub: "f", d1: "f", d2: "sub", "gone-in-f": "f" });
  });
});

describe("isInScope", () => {
  const extra = [
    ...docs,
    folder("trashed-root", "trash"),
    doc("under-trashed-root", "trashed-root"),
    doc("orphan", "missing-parent"),
    folder("below", "missing-parent"),
    doc("under-below", "below"),
  ];
  const counts = new Map<string, number>();
  const load = async (id: string) => {
    counts.set(id, (counts.get(id) ?? 0) + 1);
    return extra.find((d) => d.id === id) ?? null;
  };
  const scopes = [
    scope(["d4", "gone"], ["f"]),
    scope(["d3"], ["hidden", "sub"]),
    scope(["orphan"], ["trashed-root", "below", "loop-a"]),
    scope(["nothing"], ["missing-parent"]),
  ];

  it.each(scopes.map((sc) => [JSON.stringify(sc), sc] as const))("matches the full listing for every id: %s", async (_name, sc) => {
    const expected = inScopeIds(extra, sc);
    for (const d of [...extra, doc("unknown", "")]) {
      expect(await isInScope(load, sc, d.id), d.id).toBe(expected.has(d.id));
    }
  });

  it("loads only the id and its ancestors, each once", async () => {
    counts.clear();
    expect(await isInScope(load, scope([], ["f"]), "d2")).toBe(true);
    expect([...counts.keys()]).toEqual(["d2", "sub", "f", "hidden"]);
    expect([...counts.values()]).toEqual([1, 1, 1, 1]);
  });
});
