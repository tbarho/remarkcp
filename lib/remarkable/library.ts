import { loadDocument, loadRootIndex, type Document, type FileEntry } from "./index";

// Loads single documents by id without listing the library: the root index is read
// once, then each id costs one docSchema and one metadata GET, cached per call site.
// Unknown, deleted and unreadable ids all give null.
export type LoadDocument = (id: string) => Promise<Document | null>;

export function openLibrary(): LoadDocument {
  let index: Promise<Map<string, FileEntry>> | undefined;
  const loaded = new Map<string, Promise<Document | null>>();
  return (id) => {
    let doc = loaded.get(id);
    if (!doc) {
      index ??= loadRootIndex().then((entries) => new Map(entries.map((entry) => [entry.id, entry])));
      doc = index.then(async (entries) => {
        const entry = entries.get(id);
        const result = entry ? await loadDocument(entry) : null;
        return result === "deleted" ? null : result;
      });
      loaded.set(id, doc);
    }
    return doc;
  };
}
