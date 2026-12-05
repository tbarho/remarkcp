import { getDocumentProxy } from "unpdf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemarkableError, resetRemarkableClient } from "@/lib/remarkable";
import {
  MAX_UPLOAD_BYTES,
  crc32c,
  createFolder,
  moveDocument,
  uploadDocument,
} from "@/lib/remarkable/write";
import {
  FILES_URL,
  ROOT_GET_URL,
  ROOT_PUT_URL,
  USER_TOKEN_URL,
  fakeCloud,
  sha256,
  type Seed,
} from "./fake-cloud";

const FOLDER = "10000000-0000-0000-0000-000000000000";
const SUB = "20000000-0000-0000-0000-000000000000";
const DOC = "30000000-0000-0000-0000-000000000000";
const TRASHED = "40000000-0000-0000-0000-000000000000";
const PAGE = "50000000-0000-0000-0000-000000000000";
const BINNED = "60000000-0000-0000-0000-000000000000";
const NOW = 1800000000000;

const folderMeta = (name: string, parent = "") => ({
  visibleName: name,
  type: "CollectionType",
  parent,
  lastModified: "1700000000000",
  version: 3,
});

const docMeta = {
  visibleName: "Report",
  type: "DocumentType",
  parent: FOLDER,
  lastModified: "1700000000000",
  version: 9,
  pinned: true,
};

const SEEDS: Seed[] = [
  { id: FOLDER, meta: folderMeta("Work"), files: { [`${FOLDER}.content`]: "{}" } },
  { id: SUB, meta: folderMeta("Meetings", FOLDER) },
  {
    id: DOC,
    meta: docMeta,
    files: {
      [`${DOC}.pdf`]: "%PDF-1.4 fixture",
      [`${DOC}.content`]: '{"fileType":"pdf"}',
      [`${DOC}/${PAGE}.rm`]: "rm page bytes",
    },
  },
  { id: TRASHED, meta: folderMeta("Old", "trash") },
  { id: BINNED, meta: folderMeta("Older", TRASHED) },
];

// Metadata after a move/rename: rmapi MoveEntry bumps version and flags it.
const moved = (meta: Record<string, unknown>, change: Record<string, unknown>) => ({
  ...meta,
  ...change,
  version: ((meta.version as number | undefined) ?? 0) + 1,
  metadatamodified: true,
  lastModified: String(NOW),
});

beforeEach(() => {
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  resetRemarkableClient();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});

afterEach(() => {
  resetRemarkableClient();
  delete process.env.REMARKABLE_TOKEN;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function docHash(files: { hash: string; id: string }[]): string {
  const sorted = [...files].sort((a, b) => (a.id < b.id ? -1 : 1));
  return sha256(Buffer.concat(sorted.map((f) => Buffer.from(f.hash, "hex"))));
}

async function rejects(promise: Promise<unknown>, code: string, message?: string) {
  const err = await promise.then(
    () => {
      throw new Error("expected rejection");
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(RemarkableError);
  expect((err as RemarkableError).code).toBe(code);
  if (message) expect((err as RemarkableError).message).toBe(message);
}

describe("crc32c", () => {
  it("matches the Castagnoli check value", () => {
    // crc32c("123456789") = 0xE3069283
    expect(crc32c(Buffer.from("123456789"))).toBe(
      Buffer.from([0xe3, 0x06, 0x92, 0x83]).toString("base64"),
    );
  });
});

describe("createFolder", () => {
  it("adds a root index entry with the correct docSchema hash", async () => {
    const cloud = fakeCloud(SEEDS);
    const before = cloud.root();
    const { id } = await createFolder("Projects");

    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const rootText = cloud.rootText();
    const [schema, header] = rootText.split("\n");
    expect(schema).toBe("4");
    const root = cloud.root();
    expect(header).toBe(`0:.:${root.length}:${root.reduce((s, e) => s + e.size, 0)}`);
    expect(root.map((e) => e.id)).toEqual([...root.map((e) => e.id)].sort());
    expect(root).toHaveLength(before.length + 1);
    for (const old of before) {
      expect(root.find((e) => e.id === old.id)).toMatchObject({
        hash: old.hash,
        files: old.files,
        size: old.size,
      });
    }

    const entry = root.find((e) => e.id === id)!;
    const files = cloud.docFiles(id);
    expect(files.map((f) => f.id)).toEqual([`${id}.content`, `${id}.metadata`]);
    expect(entry.hash).toBe(docHash(files));
    expect(entry.type).toBe("0");
    expect(entry.files).toBe(2);
    expect(entry.size).toBe(files.reduce((s, f) => s + f.size, 0));
    for (const file of files) expect(sha256(cloud.blobs.get(file.hash)!)).toBe(file.hash);
    expect(cloud.text(entry.hash).startsWith("3\n")).toBe(true);

    expect(cloud.file(id, `${id}.content`).toString()).toBe("{}");
    expect(JSON.parse(cloud.file(id, `${id}.metadata`).toString())).toMatchObject({
      visibleName: "Projects",
      type: "CollectionType",
      parent: "",
      deleted: false,
    });

    const rootPut = cloud.requests.find((r) => r.url === ROOT_PUT_URL)!;
    expect(JSON.parse(rootPut.body.toString())).toEqual({
      broadcast: true,
      hash: cloud.state.hash,
      generation: 7,
    });
    expect(cloud.state.generation).toBe(8);
    const indexPut = cloud.puts().find((r) => r.headers.get("rm-filename") === "root.docSchema")!;
    expect(indexPut.headers.get("content-type")).toBe("text/plain; charset=UTF-8");
    expect(indexPut.headers.get("x-goog-hash")).toBe(`crc32c=${crc32c(indexPut.body)}`);
    expect(indexPut.headers.get("authorization")).toBe("Bearer user-token");
    const docPut = cloud.puts().find((r) => r.headers.get("rm-filename") === `${id}.docSchema`)!;
    expect(docPut.url).toBe(`${FILES_URL}/${entry.hash}`);
    expect(docPut.headers.get("content-type")).toBe("application/octet-stream");
  });

  it("creates inside a parent folder", async () => {
    const cloud = fakeCloud(SEEDS);
    const { id } = await createFolder("Q3", FOLDER);
    expect(JSON.parse(cloud.file(id, `${id}.metadata`).toString()).parent).toBe(FOLDER);
  });

  it("works on an empty account", async () => {
    const cloud = fakeCloud([]);
    const { id } = await createFolder("First");
    expect(cloud.root().map((e) => e.id)).toEqual([id]);
  });

  it("keeps a schema 4 root and recomputes its header", async () => {
    const cloud = fakeCloud(SEEDS, { rootSchema: "4" });
    const seededTotal = cloud.root().reduce((s, e) => s + e.size, 0);
    expect(cloud.rootText().split("\n")[1]).toBe(`0:.:${SEEDS.length}:${seededTotal}`);
    const { id } = await createFolder("Projects");
    const size = cloud.root().find((e) => e.id === id)!.size;
    expect(cloud.rootText().split("\n")[1]).toBe(`0:.:${SEEDS.length + 1}:${seededTotal + size}`);
    expect(cloud.root()).toHaveLength(SEEDS.length + 1);
    expect(cloud.root().some((e) => e.id === id)).toBe(true);
  });

  it.each([
    ["missing", "99999999-0000-0000-0000-000000000000", "parent not found"],
    ["a document", DOC, "parent is not a folder"],
    ["trash", "trash", "parent cannot be trash"],
    ["a folder in trash", TRASHED, "parent is in trash"],
    ["a folder nested under trash", BINNED, "parent is in trash"],
  ])("rejects a parent that is %s without writing", async (_label, parent, message) => {
    const cloud = fakeCloud(SEEDS);
    await rejects(createFolder("X", parent), "invalid_input", message);
    expect(cloud.puts()).toEqual([]);
  });

  it("rejects a deleted parent", async () => {
    const cloud = fakeCloud([{ id: FOLDER, meta: { ...folderMeta("Gone"), deleted: true } }]);
    await rejects(createFolder("X", FOLDER), "invalid_input", "parent not found");
    expect(cloud.puts()).toEqual([]);
  });

  it("rejects a parent whose index has no metadata", async () => {
    const cloud = fakeCloud([{ id: FOLDER, meta: folderMeta("Work") }]);
    const entry = cloud.root()[0];
    const index = cloud.text(entry.hash).replace(".metadata", ".other");
    cloud.blobs.set(entry.hash, Buffer.from(index));
    await rejects(createFolder("X", FOLDER), "invalid_input", "parent not found");
  });

  it.each([
    ["is not JSON", "{oops"],
    ["has the wrong shape", JSON.stringify({ type: 5 })],
  ])("fails as unavailable when parent metadata %s", async (_label, meta) => {
    const cloud = fakeCloud([{ id: FOLDER, meta }]);
    await rejects(createFolder("X", FOLDER), "unavailable");
    expect(cloud.puts()).toEqual([]);
  });

  it("retries on a generation conflict without re-uploading the document", async () => {
    const cloud = fakeCloud(SEEDS);
    cloud.state.conflicts = 1;
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const timer = vi.spyOn(globalThis, "setTimeout");
    const { id } = await createFolder("Retry");

    expect(timer.mock.calls.map((c) => c[1])).toEqual([75]);
    const rootPuts = cloud.requests.filter((r) => r.url === ROOT_PUT_URL);
    expect(rootPuts.map((r) => JSON.parse(r.body.toString()).generation)).toEqual([7, 8]);
    expect(cloud.state.generation).toBe(9);
    expect(cloud.requests.filter((r) => r.url === ROOT_GET_URL)).toHaveLength(2);
    const metaPuts = cloud.puts().filter((r) => r.headers.get("rm-filename") === `${id}.metadata`);
    expect(metaPuts).toHaveLength(1);
    expect(cloud.root().some((e) => e.id === id)).toBe(true);
  });

  it("gives up after repeated generation conflicts, backing off between tries", async () => {
    const cloud = fakeCloud(SEEDS);
    const start = cloud.state.hash;
    cloud.state.conflicts = 5;
    vi.spyOn(Math, "random").mockReturnValue(0);
    const timer = vi.spyOn(globalThis, "setTimeout");
    await rejects(createFolder("Busy"), "unavailable", "generation conflict");
    expect(timer.mock.calls.map((c) => c[1])).toEqual([50, 100, 150, 200]);
    expect(cloud.requests.filter((r) => r.url === ROOT_PUT_URL)).toHaveLength(5);
    expect(cloud.state.hash).toBe(start);
  });

  it("refreshes the user token once on 401", async () => {
    const cloud = fakeCloud(SEEDS);
    const inner = cloud.fetchMock.getMockImplementation()!;
    let first = true;
    cloud.fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === ROOT_GET_URL && first) {
        first = false;
        return new Response("", { status: 401 });
      }
      return inner(input, init);
    });
    await createFolder("Again");
    expect(cloud.requests.filter((r) => r.url === USER_TOKEN_URL)).toHaveLength(2);
  });

  it.each([
    [401, "unauthorized"],
    [500, "unavailable"],
  ])("maps a %s root PUT to %s", async (status, code) => {
    const cloud = fakeCloud(SEEDS);
    const inner = cloud.fetchMock.getMockImplementation()!;
    cloud.fetchMock.mockImplementation(async (input, init) =>
      String(input) === ROOT_PUT_URL ? new Response("", { status }) : inner(input, init),
    );
    await rejects(createFolder("X"), code);
  });

  it.each([
    ["another hash", () => Response.json({ hash: "f".repeat(64), generation: 9 })],
    ["no JSON", () => new Response("ok")],
  ])("fails when the root PUT answers %s", async (_label, answer) => {
    const cloud = fakeCloud(SEEDS);
    const start = cloud.state.hash;
    const inner = cloud.fetchMock.getMockImplementation()!;
    cloud.fetchMock.mockImplementation(async (input, init) =>
      String(input) === ROOT_PUT_URL ? answer() : inner(input, init),
    );
    await rejects(
      createFolder("X"),
      "unavailable",
      "root hash mismatch; the write may have been applied, list before retrying",
    );
    expect(cloud.state.hash).toBe(start);
  });

  it("sends the root PUT as octet-stream with a crc32c header", async () => {
    const cloud = fakeCloud(SEEDS);
    await createFolder("X");
    const rootPut = cloud.requests.find((r) => r.url === ROOT_PUT_URL)!;
    expect(rootPut.headers.get("content-type")).toBe("application/octet-stream");
    expect(rootPut.headers.get("x-goog-hash")).toBe(`crc32c=${crc32c(rootPut.body)}`);
    expect(rootPut.headers.get("rm-filename")).toBe("roothash");
  });

  it("maps a network failure to unavailable", async () => {
    const cloud = fakeCloud(SEEDS);
    const inner = cloud.fetchMock.getMockImplementation()!;
    cloud.fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === ROOT_GET_URL) throw new TypeError("fetch failed");
      return inner(input, init);
    });
    await rejects(createFolder("X"), "unavailable");
  });

  it.each([
    ["not JSON", "nope"],
    ["missing generation", JSON.stringify({ hash: "" })],
  ])("fails when the root response is %s", async (_label, body) => {
    const cloud = fakeCloud(SEEDS);
    const inner = cloud.fetchMock.getMockImplementation()!;
    cloud.fetchMock.mockImplementation(async (input, init) =>
      String(input) === ROOT_GET_URL ? new Response(body) : inner(input, init),
    );
    await rejects(createFolder("X"), "unavailable");
    expect(cloud.puts()).toEqual([]);
  });

  it("refuses a malformed metadata blob hash", async () => {
    const cloud = fakeCloud([{ id: FOLDER, meta: folderMeta("Work") }]);
    const entry = cloud.root()[0];
    const index = cloud.text(entry.hash).replace(/^[0-9a-f]{64}:/m, "zz:");
    cloud.blobs.set(entry.hash, Buffer.from(index));
    await rejects(createFolder("X", FOLDER), "unavailable");
    expect(cloud.puts()).toEqual([]);
  });

  it.each([
    ["has a sixth field", (t: string) => t.replace(/(:80000000:[^\n]+)/, "$1:9")],
    ["has four fields", (t: string) => t.replace(/:80000000:([^:\n]+):\d+:/, ":80000000:$1:")],
    ["has a non-numeric size", (t: string) => t.replace(/:\d+\n/, ":12x\n")],
    ["has a non-numeric count", (t: string) => t.replace(/:\d+:(\d+)\n/, ":two:$1\n")],
    ["has an uppercase hash", (t: string) => t.replace(/^[0-9a-f]{64}/m, (h) => h.toUpperCase())],
    ["has a blank line", (t: string) => t.replace("\n", "\n\n")],
    ["repeats an id", (t: string) => `${t}${t.split("\n")[1]}\n`],
  ])("refuses to write when a root line %s", async (_label, corrupt) => {
    const cloud = fakeCloud(SEEDS);
    cloud.blobs.set(cloud.state.hash, Buffer.from(corrupt(cloud.rootText())));
    await rejects(createFolder("X"), "unavailable", "malformed index root.docSchema");
    expect(cloud.puts()).toEqual([]);
  });

  it.each([
    ["count disagrees with its entries", (t: string) => t.replace(/^0:\.:\d+:/m, "0:.:99:")],
    ["header is missing", (t: string) => t.replace(/^0:\.:.*\n/m, "")],
    ["is only its schema line", () => "4\n"],
  ])("refuses to write when a v4 root %s", async (_label, corrupt) => {
    const cloud = fakeCloud(SEEDS, { rootSchema: "4" });
    cloud.blobs.set(cloud.state.hash, Buffer.from(corrupt(cloud.rootText())));
    await rejects(createFolder("X"), "unavailable", "malformed index root.docSchema");
    expect(cloud.puts()).toEqual([]);
  });

  it("refuses a malformed root hash before fetching it", async () => {
    const cloud = fakeCloud(SEEDS);
    const inner = cloud.fetchMock.getMockImplementation()!;
    cloud.fetchMock.mockImplementation(async (input, init) =>
      String(input) === ROOT_GET_URL
        ? Response.json({ hash: "../x", generation: 7 })
        : inner(input, init),
    );
    await rejects(createFolder("X"), "unavailable");
    expect(cloud.requests.filter((r) => r.url.startsWith(FILES_URL))).toEqual([]);
  });

  it("fails on an unknown root index schema", async () => {
    const cloud = fakeCloud(SEEDS);
    cloud.blobs.set(cloud.state.hash, Buffer.from("9\n"));
    await rejects(createFolder("X"), "unavailable");
  });

  it("refuses a malformed blob hash", async () => {
    const cloud = fakeCloud(SEEDS);
    const index = cloud.rootText().replace(/^[0-9a-f]{64}:80000000:1/m, "../x:80000000:1");
    cloud.blobs.set(cloud.state.hash, Buffer.from(index));
    await rejects(createFolder("X", FOLDER), "unavailable");
  });
});

describe("uploadDocument", () => {
  it("renders markdown to a non-empty PDF and stores it as a pdf document", async () => {
    const cloud = fakeCloud(SEEDS);
    const { id } = await uploadDocument({
      title: "Notes",
      parent: FOLDER,
      format: "markdown",
      content: "# Agenda\n\n- ship writes\n- test them",
    });

    const pdf = cloud.file(id, `${id}.pdf`);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    const doc = await getDocumentProxy(new Uint8Array(pdf));
    expect(doc.numPages).toBeGreaterThanOrEqual(1);
    const text = (await (await doc.getPage(1)).getTextContent()).items
      .map((item) => ("str" in item ? item.str : ""))
      .join(" ");
    expect(text).toContain("Agenda");
    expect(text).toContain("ship writes");

    expect(cloud.docFiles(id).map((f) => f.id)).toEqual([
      `${id}.content`,
      `${id}.metadata`,
      `${id}.pdf`,
    ]);
    const content = JSON.parse(cloud.file(id, `${id}.content`).toString());
    expect(content).toMatchObject({ fileType: "pdf", dummyDocument: false });
    expect(content.extraMetadata.LastTool).toBe("Finelinerv2");
    expect(JSON.parse(cloud.file(id, `${id}.metadata`).toString())).toMatchObject({
      visibleName: "Notes",
      type: "DocumentType",
      parent: FOLDER,
    });
    const entry = cloud.root().find((e) => e.id === id)!;
    expect(entry.hash).toBe(docHash(cloud.docFiles(id)));
  });

  it("renders html to a PDF", async () => {
    const cloud = fakeCloud(SEEDS);
    const { id } = await uploadDocument({
      title: "Page",
      format: "html",
      content: "<h1>Hello</h1><p>World</p>",
    });
    const doc = await getDocumentProxy(new Uint8Array(cloud.file(id, `${id}.pdf`)));
    expect(doc.numPages).toBe(1);
  });

  it.each([
    ["pdf", Buffer.from("%PDF-1.7 tiny")],
    ["epub", Buffer.from("PK\u0003\u0004 tiny epub")],
  ] as const)("stores base64 %s bytes unchanged", async (format, bytes) => {
    const cloud = fakeCloud(SEEDS);
    const { id } = await uploadDocument({
      title: "Book",
      format,
      content: bytes.toString("base64").replace(/(.{4})/g, "$1\n"),
    });
    expect(cloud.file(id, `${id}.${format}`)).toEqual(bytes);
    expect(JSON.parse(cloud.file(id, `${id}.content`).toString()).fileType).toBe(format);
    expect(JSON.parse(cloud.file(id, `${id}.metadata`).toString()).parent).toBe("");
  });

  it("rejects pdf content larger than 20 MB decoded", async () => {
    const cloud = fakeCloud(SEEDS);
    const bytes = Buffer.alloc(MAX_UPLOAD_BYTES + 1);
    bytes.write("%PDF-");
    await rejects(
      uploadDocument({ title: "Big", format: "pdf", content: bytes.toString("base64") }),
      "invalid_input",
      "content is larger than 20 MB",
    );
    expect(cloud.requests).toEqual([]);
  });

  it("accepts exactly 20 MB decoded", async () => {
    const cloud = fakeCloud(SEEDS);
    const bytes = Buffer.alloc(MAX_UPLOAD_BYTES);
    bytes.write("%PDF-");
    const { id } = await uploadDocument({
      title: "Edge",
      format: "pdf",
      content: bytes.toString("base64"),
    });
    expect(cloud.root().find((e) => e.id === id)!.size).toBeGreaterThan(MAX_UPLOAD_BYTES);
  });

  it("rejects markdown larger than 20 MB", async () => {
    const cloud = fakeCloud(SEEDS);
    await rejects(
      uploadDocument({ title: "Big", format: "markdown", content: "a".repeat(MAX_UPLOAD_BYTES + 1) }),
      "invalid_input",
      "content is larger than 20 MB",
    );
    expect(cloud.requests).toEqual([]);
  });

  it.each([
    ["not base64", "pdf", "%%%%", "content is not base64"],
    ["bad padding length", "pdf", "abc", "content is not base64"],
    ["not a pdf", "pdf", Buffer.from("hello").toString("base64"), "content is not a pdf file"],
    ["not an epub", "epub", Buffer.from("%PDF-").toString("base64"), "content is not a epub file"],
  ] as const)("rejects %s", async (_label, format, content, message) => {
    const cloud = fakeCloud(SEEDS);
    await rejects(uploadDocument({ title: "X", format, content }), "invalid_input", message);
    expect(cloud.requests).toEqual([]);
  });

  it("measures the markdown cap in UTF-8 bytes", async () => {
    const cloud = fakeCloud(SEEDS);
    const content = "é".repeat(MAX_UPLOAD_BYTES / 2 + 1);
    expect(content.length).toBeLessThan(MAX_UPLOAD_BYTES);
    await rejects(
      uploadDocument({ title: "Big", format: "markdown", content }),
      "invalid_input",
      "content is larger than 20 MB",
    );
    expect(cloud.requests).toEqual([]);
  });

  it("rejects a parent inside trash", async () => {
    const cloud = fakeCloud(SEEDS);
    await rejects(
      uploadDocument({ title: "X", parent: BINNED, format: "markdown", content: "hi" }),
      "invalid_input",
      "parent is in trash",
    );
    expect(cloud.puts()).toEqual([]);
  });

  it("rejects an invalid parent", async () => {
    const cloud = fakeCloud(SEEDS);
    await rejects(
      uploadDocument({ title: "X", parent: DOC, format: "markdown", content: "hi" }),
      "invalid_input",
      "parent is not a folder",
    );
    expect(cloud.puts()).toEqual([]);
  });
});

describe("moveDocument", () => {
  function untouched(cloud: ReturnType<typeof fakeCloud>, id: string) {
    const names = cloud.puts().map((r) => r.headers.get("rm-filename"));
    expect(names.sort()).toEqual([`${id}.docSchema`, `${id}.metadata`, "root.docSchema", "roothash"].sort());
  }

  it("rename changes only visibleName", async () => {
    const cloud = fakeCloud(SEEDS);
    const before = cloud.root();
    const filesBefore = cloud.docFiles(DOC);

    await expect(moveDocument({ id: DOC, newName: "Final report" })).resolves.toEqual({ id: DOC });

    expect(JSON.parse(cloud.file(DOC, `${DOC}.metadata`).toString())).toEqual(
      moved(docMeta, { visibleName: "Final report" }),
    );
    const filesAfter = cloud.docFiles(DOC);
    const others = (files: typeof filesAfter) =>
      files.filter((f) => !f.id.endsWith(".metadata")).sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(others(filesAfter)).toEqual(others(filesBefore));
    expect(others(filesAfter)).toHaveLength(3);
    expect(filesAfter.map((f) => f.id)).toContain(`${DOC}/${PAGE}.rm`);
    const after = cloud.root();
    expect(after.find((e) => e.id === DOC)!.hash).toBe(docHash(filesAfter));
    expect(after.filter((e) => e.id !== DOC).map((e) => e.hash)).toEqual(
      before.filter((e) => e.id !== DOC).map((e) => e.hash),
    );
    untouched(cloud, DOC);
  });

  it("move changes only parent", async () => {
    const cloud = fakeCloud(SEEDS);
    await moveDocument({ id: DOC, parent: SUB });
    expect(JSON.parse(cloud.file(DOC, `${DOC}.metadata`).toString())).toEqual(
      moved(docMeta, { parent: SUB }),
    );
    untouched(cloud, DOC);
  });

  it("moves to the root with an empty parent and renames in one write", async () => {
    const cloud = fakeCloud(SEEDS);
    await moveDocument({ id: DOC, parent: "", newName: "Top" });
    expect(JSON.parse(cloud.file(DOC, `${DOC}.metadata`).toString())).toEqual(
      moved(docMeta, { parent: "", visibleName: "Top" }),
    );
    expect(cloud.requests.filter((r) => r.url === ROOT_PUT_URL)).toHaveLength(1);
  });

  it.each([
    ["a folder in trash", TRASHED],
    ["a folder nested under trash", BINNED],
  ])("refuses to move into %s", async (_label, parent) => {
    const cloud = fakeCloud(SEEDS);
    await rejects(moveDocument({ id: SUB, parent }), "invalid_input", "parent is in trash");
    expect(cloud.puts()).toEqual([]);
  });

  it("restores an item from trash to a folder outside trash", async () => {
    const cloud = fakeCloud(SEEDS);
    await moveDocument({ id: TRASHED, parent: FOLDER });
    expect(JSON.parse(cloud.file(TRASHED, `${TRASHED}.metadata`).toString())).toEqual(
      moved(folderMeta("Old", "trash"), { parent: FOLDER }),
    );
  });

  it("renames an item in trash and leaves it there", async () => {
    const cloud = fakeCloud(SEEDS);
    await moveDocument({ id: BINNED, newName: "Kept" });
    expect(JSON.parse(cloud.file(BINNED, `${BINNED}.metadata`).toString())).toMatchObject({
      visibleName: "Kept",
      parent: TRASHED,
    });
  });

  it("sets parent on metadata that had none", async () => {
    const cloud = fakeCloud([
      { id: FOLDER, meta: folderMeta("Work") },
      { id: DOC, meta: { visibleName: "Loose", type: "DocumentType" } },
    ]);
    await moveDocument({ id: DOC, parent: FOLDER });
    expect(JSON.parse(cloud.file(DOC, `${DOC}.metadata`).toString())).toEqual(
      moved({ visibleName: "Loose", type: "DocumentType" }, { parent: FOLDER }),
    );
  });

  it("retries on a generation conflict", async () => {
    const cloud = fakeCloud(SEEDS);
    cloud.state.conflicts = 2;
    await moveDocument({ id: DOC, newName: "Busy" });
    expect(cloud.requests.filter((r) => r.url === ROOT_PUT_URL)).toHaveLength(3);
    expect(JSON.parse(cloud.file(DOC, `${DOC}.metadata`).toString()).visibleName).toBe("Busy");
  });

  it.each([
    ["trash parent", { id: DOC, parent: "trash" }, "parent cannot be trash"],
    ["no change", { id: DOC }, "parent or newName is required"],
    ["document parent", { id: SUB, parent: DOC }, "parent is not a folder"],
    ["missing parent", { id: DOC, parent: "nope" }, "parent not found"],
    ["folder into itself", { id: FOLDER, parent: FOLDER }, "cannot move a folder into itself"],
    ["folder into its child", { id: FOLDER, parent: SUB }, "cannot move a folder into itself"],
  ])("rejects %s without writing", async (_label, input, message) => {
    const cloud = fakeCloud(SEEDS);
    await rejects(moveDocument(input), "invalid_input", message);
    expect(cloud.puts()).toEqual([]);
  });

  it("rejects a parent chain that loops", async () => {
    const cloud = fakeCloud([
      { id: FOLDER, meta: folderMeta("A", SUB) },
      { id: SUB, meta: folderMeta("B", FOLDER) },
      { id: DOC, meta: docMeta },
    ]);
    await rejects(moveDocument({ id: DOC, parent: SUB }), "invalid_input", "parent folder chain loops");
    expect(cloud.puts()).toEqual([]);
  });

  it.each([
    ["is missing", "99999999-0000-0000-0000-000000000000", "not found"],
    ["is a document", DOC, "is not a folder"],
  ])("names the ancestor when one %s", async (_label, ancestor, problem) => {
    const cloud = fakeCloud([
      { id: FOLDER, meta: folderMeta("Orphan", ancestor) },
      { id: DOC, meta: docMeta },
      { id: SUB, meta: folderMeta("Loose") },
    ]);
    await rejects(
      moveDocument({ id: SUB, parent: FOLDER }),
      "invalid_input",
      `ancestor ${ancestor} ${problem}`,
    );
    expect(cloud.puts()).toEqual([]);
  });

  it.each([
    ["a sixth field on a page line", (t: string) => t.replace(/(\.rm:0:\d+)/, "$1:7")],
    ["a short page line", (t: string) => t.replace(/:0:(\d+)\n/, ":$1\n")],
    ["a repeated file", (t: string) => `${t}${t.split("\n")[1]}\n`],
  ])("refuses to rewrite a document index with %s", async (_label, corrupt) => {
    const cloud = fakeCloud(SEEDS);
    const entry = cloud.root().find((e) => e.id === DOC)!;
    cloud.blobs.set(entry.hash, Buffer.from(corrupt(cloud.text(entry.hash))));
    await rejects(
      moveDocument({ id: DOC, newName: "X" }),
      "unavailable",
      `malformed index ${DOC}.docSchema`,
    );
    expect(cloud.puts()).toEqual([]);
  });

  it("reports a missing id as not_found", async () => {
    const cloud = fakeCloud(SEEDS);
    await rejects(moveDocument({ id: "nope", newName: "X" }), "not_found");
    expect(cloud.puts()).toEqual([]);
  });

  it("propagates cloud errors while checking the parent", async () => {
    const cloud = fakeCloud(SEEDS);
    const inner = cloud.fetchMock.getMockImplementation()!;
    cloud.fetchMock.mockImplementation(async (input, init) => {
      const name = new Headers(init?.headers).get("rm-filename");
      return name === `${SUB}.docSchema` ? new Response("", { status: 503 }) : inner(input, init);
    });
    await rejects(moveDocument({ id: DOC, parent: SUB }), "unavailable");
    expect(cloud.puts()).toEqual([]);
  });
});

// Every item indexed the rmapi-js v4 way: header 0:<id>:N:S, hash of the body.
const V4_SEEDS: Seed[] = SEEDS.map((seed) => ({ ...seed, schema: "4" }));

describe("schema 4 document indexes", () => {
  const v4Cloud = () => {
    const cloud = fakeCloud(V4_SEEDS, { rootSchema: "4" });
    expect(cloud.text(cloud.root().find((e) => e.id === DOC)!.hash).split("\n")[1]).toMatch(
      new RegExp(`^0:${DOC}:4:\\d+$`),
    );
    return cloud;
  };

  it("moves and renames a v4 document, keeping schema 4 and its header shape", async () => {
    const cloud = v4Cloud();
    const pagesBefore = cloud.docFiles(DOC).filter((f) => !f.id.endsWith(".metadata"));

    await moveDocument({ id: DOC, parent: SUB, newName: "Moved" });

    expect(cloud.state.rejected).toEqual([]);
    expect(JSON.parse(cloud.file(DOC, `${DOC}.metadata`).toString())).toEqual(
      moved(docMeta, { parent: SUB, visibleName: "Moved" }),
    );
    const entry = cloud.root().find((e) => e.id === DOC)!;
    const text = cloud.text(entry.hash);
    const files = cloud.docFiles(DOC);
    const size = files.reduce((s, f) => s + f.size, 0);
    expect(text.split("\n").slice(0, 2)).toEqual(["4", `0:${DOC}:4:${size}`]);
    expect(entry.hash).toBe(sha256(text));
    expect(entry).toMatchObject({ files: 4, size });
    expect(files.filter((f) => !f.id.endsWith(".metadata"))).toEqual(pagesBefore);
    const names = cloud.puts().map((r) => r.headers.get("rm-filename"));
    expect(names.sort()).toEqual([`${DOC}.docSchema`, `${DOC}.metadata`, "root.docSchema", "roothash"].sort());
  });

  it("creates a folder inside a v4 folder", async () => {
    const cloud = v4Cloud();
    const { id } = await createFolder("Q4", SUB);
    expect(cloud.state.rejected).toEqual([]);
    expect(JSON.parse(cloud.file(id, `${id}.metadata`).toString()).parent).toBe(SUB);
  });

  it("uploads into a v4 folder and writes the new document as v3", async () => {
    const cloud = v4Cloud();
    const others = cloud.root();
    const { id } = await uploadDocument({ title: "Notes", parent: SUB, format: "markdown", content: "# hi" });
    expect(cloud.state.rejected).toEqual([]);
    expect(JSON.parse(cloud.file(id, `${id}.metadata`).toString()).parent).toBe(SUB);
    const entry = cloud.root().find((e) => e.id === id)!;
    expect(cloud.text(entry.hash).split("\n")[0]).toBe("3");
    expect(entry.hash).toBe(docHash(cloud.docFiles(id)));
    expect(cloud.root().filter((e) => e.id !== id)).toEqual(others);
  });

  it.each([
    ["names the root", (t: string) => t.replace(`0:${DOC}:`, "0:.:")],
    ["names another id", (t: string) => t.replace(`0:${DOC}:`, `0:${FOLDER}:`)],
    ["has a count that disagrees", (t: string) => t.replace(`0:${DOC}:4:`, `0:${DOC}:3:`)],
    ["has a non-numeric count", (t: string) => t.replace(`0:${DOC}:4:`, `0:${DOC}:four:`)],
    ["has a non-numeric size", (t: string) => t.replace(/^(0:[^:]+:4:)\d+$/m, "$1big")],
    ["is missing", (t: string) => t.replace(/^0:.*\n/m, "")],
  ])("refuses a v4 document index whose header %s", async (_label, corrupt) => {
    const cloud = v4Cloud();
    const entry = cloud.root().find((e) => e.id === DOC)!;
    const before = cloud.text(entry.hash);
    const after = corrupt(before);
    expect(after).not.toBe(before);
    cloud.blobs.set(entry.hash, Buffer.from(after));
    await rejects(
      moveDocument({ id: DOC, newName: "X" }),
      "unavailable",
      `malformed index ${DOC}.docSchema`,
    );
    expect(cloud.puts()).toEqual([]);
  });

  it("refuses a v4 folder index with a wrong header id when creating inside it", async () => {
    const cloud = v4Cloud();
    const entry = cloud.root().find((e) => e.id === FOLDER)!;
    cloud.blobs.set(entry.hash, Buffer.from(cloud.text(entry.hash).replace(`0:${FOLDER}:`, `0:${SUB}:`)));
    await rejects(createFolder("X", SUB), "unavailable", `malformed index ${FOLDER}.docSchema`);
    expect(cloud.puts()).toEqual([]);
  });
});

describe("fake cloud", () => {
  const putBlob = (hash: string, name: string, body: string) =>
    fetch(`${FILES_URL}/${hash}`, {
      method: "PUT",
      headers: { "rm-filename": name, "x-goog-hash": `crc32c=${crc32c(Buffer.from(body))}` },
      body,
    });
  const putRoot = (index: string) =>
    putBlob(sha256(index), "root.docSchema", index).then(() => {
      const body = JSON.stringify({ broadcast: true, hash: sha256(index), generation: 7 });
      return fetch(ROOT_PUT_URL, {
        method: "PUT",
        headers: { "x-goog-hash": `crc32c=${crc32c(Buffer.from(body))}` },
        body,
      });
    });

  it("rejects an unsorted root like the real cloud", async () => {
    const cloud = fakeCloud(SEEDS);
    const [, ...lines] = cloud.rootText().trim().split("\n");
    const total = cloud.root().reduce((s, e) => s + e.size, 0);
    const index = `4\n0:.:${lines.length}:${total}\n${lines.reverse().join("\n")}\n`;
    expect((await putRoot(index)).status).toBe(400);
    expect(cloud.state.rejected).toEqual(["invalid root schema"]);
  });

  it("rejects a root entry whose counts disagree with its docSchema", async () => {
    const cloud = fakeCloud(SEEDS);
    const lines = cloud.rootText().trim().split("\n").slice(1);
    lines[0] = lines[0].replace(/:(\d+)$/, (_m, size) => `:${Number(size) + 1}`);
    const total = cloud.root().reduce((s, e) => s + e.size, 0) + 1;
    expect((await putRoot(`4\n0:.:${lines.length}:${total}\n${lines.join("\n")}\n`)).status).toBe(400);
    expect(cloud.state.rejected).toEqual([`bad entry ${FOLDER}`]);
  });

  it("rejects a docSchema stored under a hash that is not its hash of hashes", async () => {
    const cloud = fakeCloud(SEEDS);
    const index = cloud.text(cloud.root().find((e) => e.id === DOC)!.hash);
    expect((await putBlob(sha256(index), `${DOC}.docSchema`, index)).status).toBe(400);
    expect(cloud.state.rejected).toEqual(["docSchema hash mismatch"]);
  });

  it("rejects a v4 docSchema stored under its hash of hashes", async () => {
    const cloud = fakeCloud(V4_SEEDS, { rootSchema: "4" });
    const index = cloud.text(cloud.root().find((e) => e.id === DOC)!.hash);
    const files = cloud.docFiles(DOC);
    expect((await putBlob(docHash(files), `${DOC}.docSchema`, index)).status).toBe(400);
    expect((await putBlob(sha256(index), `${FOLDER}.docSchema`, index)).status).toBe(400);
    expect(cloud.state.rejected).toEqual(["docSchema hash mismatch", "bad v4 header"]);
  });

  it("rejects blobs with a wrong hash or crc32c", async () => {
    const cloud = fakeCloud(SEEDS);
    expect((await putBlob("0".repeat(64), "x.pdf", "body")).status).toBe(400);
    const bad = await fetch(`${FILES_URL}/${sha256("body")}`, {
      method: "PUT",
      headers: { "rm-filename": "x.pdf", "x-goog-hash": "crc32c=AAAAAA==" },
      body: "body",
    });
    expect(bad.status).toBe(400);
    expect(cloud.state.rejected).toEqual(["blob hash mismatch", "bad crc32c"]);
  });

  it("accepts every write the tools make", async () => {
    const cloud = fakeCloud(SEEDS, { rootSchema: "4" });
    const { id } = await createFolder("New", FOLDER);
    await uploadDocument({ title: "Doc", parent: id, format: "markdown", content: "# x" });
    await moveDocument({ id: DOC, parent: id, newName: "Moved" });
    expect(cloud.state.rejected).toEqual([]);
    expect(cloud.root()).toHaveLength(SEEDS.length + 2);
  });
});
