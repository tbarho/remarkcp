import type { Scope } from "./auth";
import { isTrashed, type Document } from "./remarkable";
import type { LoadDocument } from "./remarkable/library";

// Ids a scope covers right now: each listed id and everything under a listed
// folder. Resolved from the current tree on every call; trash is never covered.
export function inScopeIds(docs: Document[], scope: Scope): Set<string> {
  const roots = new Set([...scope.notebooks, ...scope.folders]);
  const byId = new Map(docs.map((doc) => [doc.id, doc]));
  const covered = (doc: Document): boolean => {
    const seen = new Set<string>();
    for (let cur: Document | undefined = doc; cur && !seen.has(cur.id); cur = byId.get(cur.parent)) {
      if (roots.has(cur.id)) return true;
      seen.add(cur.id);
    }
    return false;
  };
  return new Set(
    docs.filter((doc) => !isTrashed(doc, byId) && covered(doc)).map((doc) => doc.id),
  );
}

// The library as the scope sees it: out of scope items are gone and an item whose
// parent is out of scope moves to the root, so no ancestor name can appear in a path.
export function scopedDocs(docs: Document[], scope: Scope): Document[] {
  const ids = inScopeIds(docs, scope);
  return docs
    .filter((doc) => ids.has(doc.id))
    .map((doc) => (ids.has(doc.parent) ? doc : { ...doc, parent: "" }));
}

// Same answer as inScopeIds(...).has(id), reading only the id and its ancestors.
// The walk goes on past a scope root so a trashed ancestor still excludes; a
// missing link below the root fails closed.
export async function isInScope(
  load: LoadDocument,
  scope: Scope,
  id: string,
): Promise<boolean> {
  const roots = new Set([...scope.notebooks, ...scope.folders]);
  const seen = new Set<string>();
  let covered = false;
  for (let cur = id; cur && !seen.has(cur); ) {
    const doc = await load(cur);
    if (!doc) break;
    if (doc.parent === "trash") return false;
    covered ||= roots.has(doc.id);
    seen.add(cur);
    cur = doc.parent;
  }
  return covered;
}
