import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import { readDocument, resetRemarkableClient } from "@/lib/remarkable";
import { appendPdfPage } from "@/lib/remarkable/append";
import { MAX_UPLOAD_BYTES } from "@/lib/remarkable/write";
import { ROOT_GET_URL, ROOT_PUT_URL, fakeCloud, sha256, type Seed } from "./fake-cloud";
import { blobStore, resetBlob } from "./fake-blob";
import { DOC, OTHER, PAGE1, PAGE2, devicePage, notebook } from "./device-page";
import { ROLL, pdfBytes, pdfSeed } from "./append-doc";
import { makePng, rect } from "./make-png";

vi.mock("@vercel/blob", () => import("./fake-blob"));

const PNG = makePng(200, 100, rect(20, 20, 160, 10)).toString("base64");
const b64 = async (sizes: [number, number][]) => Buffer.from(await pdfBytes(sizes)).toString("base64");
const other: Seed = { id: OTHER, meta: { visibleName: "Other", type: "DocumentType" }, files: { [`${OTHER}.content`]: "{}" } };
const pagesOf = async (bytes: Uint8Array) => (await PDFDocument.load(bytes)).getPages().map((p) => p.getSize());
const refused = (message: string) => expect.objectContaining({ code: "invalid_input", message });
const rm1 = `${ROLL}/${PAGE1}.rm`;

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
let logs: Record<string, unknown>[] = [];
const events = (outcome: string) => logs.filter((l) => l.outcome === outcome);

async function setup(opts: Parameters<typeof pdfSeed>[0] = {}, extra: Seed[] = [other]) {
  return fakeCloud([await pdfSeed(opts), ...extra]);
}
type Cloud = Awaited<ReturnType<typeof setup>>;
const append = (extra: Partial<Parameters<typeof appendPdfPage>[0]> = {}) =>
  appendPdfPage({ id: ROLL, png: PNG, expectedPageCount: 2, ...extra });

beforeEach(() => {
  process.env.REMARKABLE_TOKEN = "fixture-device-token";
  process.env.REMARKCP_APPEND_IDS = `${ROLL}, ${DOC}`;
  process.env.BLOB_STORE_ID = "fixture-store";
  resetBlob();
  logs = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    logs.push(JSON.parse(String(line)));
  });
});

afterEach(() => {
  for (const key of ["REMARKABLE_TOKEN", "REMARKCP_APPEND_IDS", "REMARKCP_STROKE_WRITE_IDS", "BLOB_STORE_ID"]) delete process.env[key];
  resetRemarkableClient();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("append_pdf_page", () => {
  it.each(["3", "4"] as const)("A1: schema %s adds a last page and leaves every older page, ink file and page id alone", async (schema) => {
    const c = await setup({ schema });
    const before = c.docFiles(ROLL);
    const inkBefore = c.file(ROLL, rm1);
    const otherLine = c.root().find((r) => r.id === OTHER)!.hash;
    const oldPages = await pagesOf(c.file(ROLL, `${ROLL}.pdf`));
    const res = await append();
    expect(res).toMatchObject({ id: ROLL, pageCountBefore: 2, pageCountAfter: 3, attempts: 1, verified: true, restored: false });
    const after = c.docFiles(ROLL);
    // only the pdf, content and metadata files change
    expect(after.filter((f) => before.find((b) => b.id === f.id)?.hash !== f.hash).map((f) => f.id).sort()).toEqual(
      [`${ROLL}.content`, `${ROLL}.metadata`, `${ROLL}.pdf`].sort(),
    );
    expect(c.file(ROLL, rm1).equals(inkBefore)).toBe(true);
    expect(c.root().find((r) => r.id === OTHER)!.hash).toBe(otherLine);
    const pdf = c.file(ROLL, `${ROLL}.pdf`);
    expect(res.pdfBytes).toBe(pdf.length);
    expect((await pagesOf(pdf)).slice(0, 2)).toEqual(oldPages);
    expect(await pagesOf(pdf)).toHaveLength(3);
    const content = JSON.parse(c.file(ROLL, `${ROLL}.content`).toString());
    expect(content.pageCount).toBe(3);
    expect(content.cPages.pages.slice(0, 2).map((p: { id: string }) => p.id)).toEqual([PAGE1, PAGE2]);
    expect(content.cPages.pages[2]).toEqual({
      id: res.pageId,
      idx: { timestamp: "1:2", value: "bc" },
      redir: { timestamp: "1:2", value: 2 },
      template: { timestamp: "1:1", value: "Blank" },
    });
    expect(content.cPages.uuids).toHaveLength(1);
    const meta = JSON.parse(c.file(ROLL, `${ROLL}.metadata`).toString());
    expect(meta).toMatchObject({ visibleName: "Rolling", version: 5 });
    expect(meta.lastModified).not.toBe("1700000000000");
    expect(blobStore.has(`backups/${res.backupId}/manifest.json`)).toBe(true);
    expect(events("committed")).toHaveLength(1);
    expect(events("verified")).toEqual([expect.objectContaining({ tool: "append_pdf_page", docId: ROLL })]);
  });

  it("A2: a one page pdf input is appended like a png", async () => {
    const c = await setup();
    const res = await append({ png: undefined, pdf: await b64([[100, 150]]) });
    expect(res).toMatchObject({ pageCountAfter: 3, verified: true });
    expect((await pagesOf(c.file(ROLL, `${ROLL}.pdf`))).at(-1)).toEqual({ width: 100, height: 150 });
  });

  it("A3: a PDF never opened on the device has no cPages: only pageCount grows and pageId is null", async () => {
    const c = await setup({ ink: false, content: { fileType: "pdf", pageCount: 0 }, meta: { visibleName: "R", type: "DocumentType" } });
    const res = await append();
    expect(res).toMatchObject({ pageCountBefore: 2, pageCountAfter: 3, pageId: null, verified: true });
    expect(JSON.parse(c.file(ROLL, `${ROLL}.content`).toString())).toEqual({ fileType: "pdf", pageCount: 3 });
    expect(JSON.parse(c.file(ROLL, `${ROLL}.metadata`).toString()).version).toBe(1);
  });

  it("A8: a tablet content.pages list gets a new last page id; ink, older ids and other fields stay", async () => {
    const c = await setup({ content: { fileType: "pdf", pageCount: 2, pages: [PAGE1, PAGE2], extra: { keep: true } } });
    const inkBefore = c.file(ROLL, rm1);
    const res = await append();
    expect(res).toMatchObject({ pageCountBefore: 2, pageCountAfter: 3, verified: true });
    expect(res.pageId).toEqual(expect.any(String));
    expect(JSON.parse(c.file(ROLL, `${ROLL}.content`).toString())).toEqual({
      fileType: "pdf",
      pageCount: 3,
      pages: [PAGE1, PAGE2, res.pageId],
      extra: { keep: true },
    });
    expect(c.file(ROLL, rm1).equals(inkBefore)).toBe(true);
  });

  it("A9: redirectionPageMap gets the new PDF page; an inserted note page (-1) is fine", async () => {
    const c = await setup({ content: { fileType: "pdf", pageCount: 3, pages: [PAGE1, "ins", PAGE2], redirectionPageMap: [0, -1, 1] } });
    const res = await append({ expectedPageCount: 3 });
    const content = JSON.parse(c.file(ROLL, `${ROLL}.content`).toString());
    expect(content).toMatchObject({ pageCount: 4, pages: [PAGE1, "ins", PAGE2, res.pageId], redirectionPageMap: [0, -1, 1, 2] });
  });

  it("A4: idx sorts after the highest existing idx, even with missing idx rows and a numeric one", async () => {
    const rowsOf = (c: Cloud) => JSON.parse(c.file(ROLL, `${ROLL}.content`).toString()).cPages.pages;
    const c = await setup({ content: { fileType: "pdf", cPages: { pages: [{ id: PAGE1, redir: { value: 0 } }, { id: PAGE2, idx: { value: "zz" }, redir: { value: 1 } }, { id: "p3", idx: { value: "a" } }] } } });
    await append({ expectedPageCount: 3 });
    expect(rowsOf(c).at(-1).idx.value).toBe("zzm");
    const d = await setup({ content: { fileType: "pdf", cPages: { pages: [{ id: PAGE1, idx: { value: 7 }, redir: { value: 0 } }, { id: PAGE2, redir: { value: 1 } }] } } });
    await append();
    expect(rowsOf(d).at(-1).idx.value).toBe("7m");
  });

  it("A5: the idx keeps its length append after append and only grows past z", async () => {
    const c = await setup();
    const last = () => JSON.parse(c.file(ROLL, `${ROLL}.content`).toString()).cPages.pages.at(-1).idx.value;
    await append();
    expect(last()).toBe("bc");
    await append({ expectedPageCount: 3 });
    expect(last()).toBe("bd");
    const d = await setup({ content: { fileType: "pdf", cPages: { pages: [{ id: PAGE1, idx: { value: "ay" }, redir: { value: 0 } }, { id: PAGE2, idx: { value: "az" }, redir: { value: 1 } }] } } });
    const lastD = () => JSON.parse(d.file(ROLL, `${ROLL}.content`).toString()).cPages.pages.at(-1).idx.value;
    await append();
    expect(lastD()).toBe("azm");
    await append({ expectedPageCount: 3 });
    expect(lastD()).toBe("azn");
  });

  it("A6: a notebook page inserted in the PDF (no redir) is fine as long as every PDF page is listed", async () => {
    const c = await setup({ content: { fileType: "pdf", cPages: { pages: [{ id: PAGE1, idx: { value: "ba" }, redir: { value: 0 } }, { id: "ins", idx: { value: "bb" } }, { id: PAGE2, idx: { value: "bc" }, redir: { value: 1 } }] } } });
    await append({ expectedPageCount: 3 });
    expect(JSON.parse(c.file(ROLL, `${ROLL}.content`).toString()).cPages.pages.at(-1)).toMatchObject({ idx: { value: "bd" }, redir: { value: 2 } });
  });

  it("A7: a page deleted on the tablet stays deleted and hidden; the new row sorts after it and is shown", async () => {
    const deleted = { id: PAGE2, idx: { value: "bz" }, redir: { value: 1 }, deleted: { value: 1 } };
    const c = await setup({ content: { fileType: "pdf", cPages: { pages: [{ id: PAGE1, idx: { value: "ba" }, redir: { value: 0 } }, deleted] } } });
    const res = await append({ expectedPageCount: 1 });
    expect(res).toMatchObject({ pageCountBefore: 1, pageCountAfter: 2, verified: true });
    const rows = JSON.parse(c.file(ROLL, `${ROLL}.content`).toString()).cPages.pages;
    expect(rows[1]).toEqual(deleted);
    expect(rows[2]).toMatchObject({ id: res.pageId, idx: { value: "bzm" }, redir: { value: 2 } });
    const read = await readDocument(ROLL);
    expect(read).toMatchObject({ pageCount: 2 });
    expect(read.pages.map((p) => p.page)).toEqual([1, 2]);
  });

  describe("tablet page counts", () => {
    const contentOf = (c: Cloud) => JSON.parse(c.file(ROLL, `${ROLL}.content`).toString());
    const row = (id: string, idx: string, redir: number) => ({ id, idx: { timestamp: "1:2", value: idx }, redir: { timestamp: "1:2", value: redir } });
    const rows = [row(PAGE1, "ba", 0), row(PAGE2, "bb", 1)];

    it("C1: cPages.original and originalPageCount follow the PDF; the timestamp counter steps up", async () => {
      const c = await setup({ content: { fileType: "pdf", pageCount: 2, originalPageCount: 2, cPages: { original: { timestamp: "1:3", value: 2 }, pages: rows } } });
      await append();
      expect(contentOf(c)).toMatchObject({ pageCount: 3, originalPageCount: 3, cPages: { original: { timestamp: "1:4", value: 3 } } });
      await append({ expectedPageCount: 3 });
      expect(contentOf(c)).toMatchObject({ originalPageCount: 4, cPages: { original: { timestamp: "1:5", value: 4 } } });
    });

    it("C2: a timestamp that is not author:counter stays as it is", async () => {
      const c = await setup({ content: { fileType: "pdf", cPages: { original: { timestamp: "weird", value: 2 }, pages: rows } } });
      await append();
      expect(contentOf(c).cPages.original).toEqual({ timestamp: "weird", value: 3 });
    });

    it("C3: an original without a timestamp gets a value only", async () => {
      const c = await setup({ content: { fileType: "pdf", cPages: { original: { value: 2 }, pages: rows } } });
      await append();
      expect(contentOf(c).cPages.original).toEqual({ value: 3 });
    });

    it("C4: absent or odd original and originalPageCount are not invented", async () => {
      for (const cPages of [{ pages: rows }, { original: null, pages: rows }, { original: { value: "2" }, pages: rows }]) {
        const c = await setup({ content: { fileType: "pdf", cPages } });
        await append();
        const content = contentOf(c);
        expect(content).not.toHaveProperty("originalPageCount");
        expect(content.cPages.original).toEqual(cPages.original);
      }
    });

    it("C5: originalPageCount grows for a tablet page list and for a bare PDF", async () => {
      const c = await setup({ content: { fileType: "pdf", pageCount: 2, originalPageCount: 2, pages: [PAGE1, PAGE2] } });
      await append();
      expect(contentOf(c)).toMatchObject({ pageCount: 3, originalPageCount: 3 });
      const d = await setup({ ink: false, content: { fileType: "pdf", pageCount: 0, originalPageCount: 2 } });
      await append();
      expect(contentOf(d)).toEqual({ fileType: "pdf", pageCount: 3, originalPageCount: 3 });
    });

    it("C7: cPages.original follows the PDF without a cPages page list", async () => {
      const c = await setup({ content: { fileType: "pdf", pageCount: 2, pages: [PAGE1, PAGE2], cPages: { original: { timestamp: "1:1", value: 2 } } } });
      const res = await append();
      expect(contentOf(c)).toMatchObject({ pageCount: 3, pages: [PAGE1, PAGE2, res.pageId], cPages: { original: { timestamp: "1:2", value: 3 } } });
      expect(res.verified).toBe(true);
    });

    it("C6: with a deleted page the physical count, not the visible one, is stored", async () => {
      const deleted = { ...row(PAGE2, "bz", 1), deleted: { value: 1 } };
      const c = await setup({ content: { fileType: "pdf", pageCount: 1, originalPageCount: 2, cPages: { original: { timestamp: "1:1", value: 2 }, pages: [rows[0], deleted] } } });
      await append({ expectedPageCount: 1 });
      expect(contentOf(c)).toMatchObject({ pageCount: 2, originalPageCount: 3, cPages: { original: { timestamp: "1:2", value: 3 } } });
    });
  });

  describe("refusals write nothing", () => {
    const nothing = (c: Cloud) => {
      expect(c.puts()).toEqual([]);
      expect(blobStore.size).toBe(0);
    };

    it("R1: an id outside REMARKCP_APPEND_IDS", async () => {
      const c = await setup();
      await expect(append({ id: OTHER })).rejects.toThrow(refused("document not enabled for append"));
      delete process.env.REMARKCP_APPEND_IDS;
      await expect(append()).rejects.toThrow(refused("document not enabled for append"));
      expect(c.requests).toEqual([]);
    });

    it("R2: not exactly one of pdf or png", async () => {
      const c = await setup();
      await expect(append({ png: undefined })).rejects.toThrow(refused("give exactly one of pdf or png"));
      await expect(append({ pdf: await b64([[100, 100]]) })).rejects.toThrow(refused("give exactly one of pdf or png"));
      expect(c.requests).toEqual([]);
    });

    it("R3: bad pdf input", async () => {
      const c = await setup();
      const noPng = { png: undefined };
      await expect(append({ ...noPng, pdf: "not base64!" })).rejects.toThrow(refused("content is not base64"));
      await expect(append({ ...noPng, pdf: Buffer.from("hello world").toString("base64") })).rejects.toThrow(refused("content is not a pdf file"));
      await expect(append({ ...noPng, pdf: Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(3 * 1024 * 1024)]).toString("base64") })).rejects.toThrow(refused("pdf is larger than 3 MB"));
      await expect(append({ ...noPng, pdf: Buffer.from("%PDF-1.7 garbage").toString("base64") })).rejects.toThrow(refused("unreadable or encrypted PDF"));
      await expect(append({ ...noPng, pdf: await b64([[100, 100], [100, 100]]) })).rejects.toThrow(refused("pdf must have exactly one page"));
      await expect(append({ png: Buffer.from("nope").toString("base64") })).rejects.toThrow(refused("not a PNG"));
      expect(c.requests).toEqual([]);
    });

    it("R4: a notebook is refused untouched", async () => {
      process.env.REMARKCP_APPEND_IDS = DOC;
      const c = fakeCloud([notebook(), other]);
      const before = c.rootText();
      await expect(append({ id: DOC })).rejects.toThrow(refused("only PDF documents can be appended to"));
      expect(c.rootText()).toBe(before);
      nothing(c);
    });

    it("R5: a missing document, a trashed one and one with no pdf file", async () => {
      const c = await setup({ pdf: null });
      await expect(append({ id: DOC })).rejects.toMatchObject({ code: "not_found" });
      await expect(append()).rejects.toThrow(refused("document has no PDF file"));
      const d = await setup({ meta: { visibleName: "R", type: "DocumentType", deleted: true } });
      await expect(append()).rejects.toThrow(refused("only PDF documents can be appended to"));
      nothing(c);
      nothing(d);
    });

    it("R6: an unreadable stored pdf", async () => {
      const c = await setup({ pdf: Buffer.from("%PDF-1.7 broken") });
      await expect(append()).rejects.toThrow(refused("unreadable or encrypted PDF"));
      nothing(c);
    });

    it("R7: a changed page count aborts without retry", async () => {
      const c = await setup();
      await expect(append({ expectedPageCount: 5 })).rejects.toThrow(refused("page count changed; the document has 2 pages now"));
      expect(events("page_count_changed")).toHaveLength(1);
      expect(c.requests.filter((r) => r.url === ROOT_GET_URL)).toHaveLength(1);
      nothing(c);
    });

    it("R8: a page the tablet added while we worked fails the count check on the retry", async () => {
      const c = await setup();
      c.state.intercept = (req, n) => {
        if (req.method === "GET" && req.url === ROOT_GET_URL && n === 2) {
          c.tabletWrite(ROLL, `${ROLL}.content`, JSON.stringify({ fileType: "pdf", cPages: { pages: [{ id: PAGE1 }, { id: PAGE2 }, { id: "x" }] } }));
        }
        return undefined;
      };
      await expect(append()).rejects.toThrow(refused("page count changed; the document has 3 pages now"));
      expect(c.puts().filter((r) => r.url === ROOT_PUT_URL)).toEqual([]);
    });

    it("R9: the document would pass 20 MB", async () => {
      const doc = await PDFDocument.load(await pdfBytes([[300, 400], [200, 500]]));
      doc.getPage(0).node.set(doc.context.obj("Big"), doc.context.register(doc.context.stream(Buffer.alloc(MAX_UPLOAD_BYTES))));
      const c = await setup({ pdf: await doc.save() });
      await expect(append()).rejects.toThrow(refused("document is full; a new rolling document is needed"));
      nothing(c);
    });

    it("R10: a merge that does not keep the old pages is not committed", async () => {
      const c = await setup();
      const old = await pdfBytes([[300, 400], [200, 500]]);
      vi.spyOn(PDFDocument.prototype, "save").mockResolvedValueOnce(old);
      await expect(append()).rejects.toMatchObject({ code: "unavailable", message: expect.stringContaining("merged PDF does not match the original") });
      nothing(c);
    });

    it("R12: a page list that does not show every PDF page is refused before any backup", async () => {
      const rows = (extra: object[]) => ({ fileType: "pdf", cPages: { pages: extra } });
      const cases: Record<string, { content: Record<string, unknown>; expected: number }> = {
        "empty cPages list": { content: rows([]), expected: 2 },
        "one page missing": { content: rows([{ id: PAGE1, idx: { value: "ba" }, redir: { value: 0 } }]), expected: 1 },
        "a deleted row for another page only": { content: rows([{ id: PAGE1, idx: { value: "ba" }, redir: { value: 0 }, deleted: { value: 1 } }]), expected: 2 },
        "every row deleted": { content: rows([{ id: PAGE1, idx: { value: "ba" }, redir: { value: 0 }, deleted: { value: 1 } }, { id: PAGE2, idx: { value: "bb" }, redir: { value: 1 }, deleted: { value: 1 } }]), expected: 2 },
      };
      for (const { content, expected } of Object.values(cases)) {
        const c = await setup({ content });
        await expect(append({ expectedPageCount: expected })).rejects.toThrow(refused("unsupported page list: the document's page list does not match its PDF"));
        nothing(c);
      }
    });

    it("R13: ink files without any page list are refused", async () => {
      const ink = await setup({ content: { fileType: "pdf", pageCount: 2 } });
      await expect(append({ expectedPageCount: 1 })).rejects.toThrow(refused("unsupported page list: the document lists its pages outside cPages"));
      nothing(ink);
    });

    it("R14: a content.pages list that does not match the PDF is refused before any backup", async () => {
      const mismatch = refused("unsupported page list: the document's page list does not match its PDF");
      const cases: { extra: Record<string, unknown>; pages?: unknown[] }[] = [
        { extra: {} , pages: [PAGE1] },
        { extra: { redirectionPageMap: "0,1" } },
        { extra: { redirectionPageMap: [0] } },
        { extra: { redirectionPageMap: [0, 0] } },
        { extra: { redirectionPageMap: [0, 1.5] } },
        { extra: { redirectionPageMap: [0, -1] } },
        { extra: { redirectionPageMap: [0, 1, 2] }, pages: [PAGE1, PAGE2, "33333333-3333-4333-8333-333333333333"] },
        { extra: { redirectionPageMap: [0, 1, -2] }, pages: [PAGE1, PAGE2, "33333333-3333-4333-8333-333333333333"] },
        { extra: { redirectionPageMap: [0, 1, 1] }, pages: [PAGE1, PAGE2, "33333333-3333-4333-8333-333333333333"] },
      ];
      for (const { extra, pages } of cases) {
        const c = await setup({ content: { fileType: "pdf", pageCount: 2, pages: pages ?? [PAGE1, PAGE2], ...extra } });
        await expect(append({ expectedPageCount: pages?.length ?? 2 })).rejects.toThrow(mismatch);
        nothing(c);
      }
    });

    it("R15: a content.pages list that is not all strings is not used", async () => {
      const c = await setup({ content: { fileType: "pdf", pageCount: 2, pages: [PAGE1, 7] } });
      await expect(append({ expectedPageCount: 1 })).rejects.toThrow(refused("unsupported page list: the document lists its pages outside cPages"));
      nothing(c);
    });

    it("R11: no backup storage stops before any cloud write", async () => {
      const c = await setup();
      delete process.env.BLOB_STORE_ID;
      await expect(append()).rejects.toMatchObject({ code: "unconfigured" });
      expect(c.puts()).toEqual([]);
    });
  });

  describe("sync", () => {
    it("S1: a root change on another document retries and keeps it", async () => {
      const c = await setup();
      c.state.intercept = (req, n) => {
        if (req.method === "GET" && req.url === ROOT_GET_URL && n === 2) c.tabletWrite(OTHER, `${OTHER}.content`, '{"x":1}');
        return undefined;
      };
      const res = await append();
      expect(res.attempts).toBe(2);
      expect(c.file(OTHER, `${OTHER}.content`).toString()).toBe('{"x":1}');
      expect(events("root_changed")).toHaveLength(1);
    });

    it("S2: three 412s give up with nothing committed", async () => {
      const c = await setup();
      const before = c.rootText();
      c.state.conflicts = 3;
      await expect(append()).rejects.toMatchObject({ code: "unavailable", status: 412, message: expect.stringContaining("nothing committed after 3 attempts") });
      expect(c.rootText()).toBe(before);
      expect(events("conflict_412")).toHaveLength(3);
      expect(events("gave_up")).toHaveLength(1);
    });

    it("S3: one 412 then success", async () => {
      const c = await setup();
      c.state.conflicts = 1;
      expect((await append()).attempts).toBe(2);
    });

    it("S4: past the deadline nothing is committed", async () => {
      const c = await setup();
      const t0 = Date.now();
      let clock = t0;
      vi.spyOn(Date, "now").mockImplementation(() => clock);
      vi.spyOn(console, "log").mockImplementation((line: unknown) => {
        const l = JSON.parse(String(line));
        logs.push(l);
        if (l.outcome === "backed_up") clock = t0 + 151_000;
      });
      await expect(append()).rejects.toMatchObject({ code: "unavailable", message: expect.stringContaining("deadline; nothing committed; backupId ") });
      expect(c.puts()).toEqual([]);
      expect(events("deadline")).toHaveLength(1);
    });

    it("S5: a failing root PUT is reported with the backupId", async () => {
      const c = await setup();
      c.state.intercept = (req) => (req.url === ROOT_PUT_URL ? new Response("", { status: 500 }) : undefined);
      await expect(append()).rejects.toMatchObject({ code: "unavailable", message: expect.stringMatching(/backupId \S+$/) });
    });
  });

  describe("verify", () => {
    // After our pdf PUT, reads of it return other bytes.
    const tamper = (c: Cloud, bytes: () => Uint8Array) => {
      let hash = "";
      c.state.intercept = (req) => {
        if (req.method === "PUT" && req.headers.get("rm-filename") === `${ROLL}.pdf`) hash = sha256(req.body);
        if (req.method === "GET" && hash && req.url.endsWith(`/${hash}`)) return new Response(new Uint8Array(bytes()));
        return undefined;
      };
    };

    // After our content PUT, reads of it return an edited copy.
    const edit = (c: Cloud, change: (content: Json) => void) => {
      let hash = "";
      c.state.intercept = (req) => {
        if (req.method === "PUT" && req.headers.get("rm-filename") === `${ROLL}.content`) hash = sha256(req.body);
        if (req.method === "GET" && hash && req.url.endsWith(`/${hash}`)) {
          const content = JSON.parse(c.file(ROLL, `${ROLL}.content`).toString());
          change(content);
          return new Response(JSON.stringify(content));
        }
        return undefined;
      };
    };
    const full = { fileType: "pdf", pageCount: 2, originalPageCount: 2, cPages: { original: { timestamp: "1:3", value: 2 }, pages: [
      { id: PAGE1, idx: { value: "ba" }, redir: { value: 0 } },
      { id: PAGE2, idx: { value: "bb" }, redir: { value: 1 } },
    ] } };

    it.each([
      ["stale cPages.original", (x: Json) => (x.cPages.original.value = 2)],
      ["stale originalPageCount", (x: Json) => (x.originalPageCount = 2)],
      ["no row for the new page", (x: Json) => x.cPages.pages.pop()],
      ["a row pointing elsewhere", (x: Json) => (x.cPages.pages[2].redir.value = 1)],
    ])("V7: %s on read-back restores", async (_name, change) => {
      const c = await setup({ content: full });
      edit(c, change);
      expect(await append()).toMatchObject({ verified: false, restored: true, reason: "mismatch" });
    });

    it("V8: a content.pages list without the new id, or a map pointing elsewhere, restores", async () => {
      const tablet = { fileType: "pdf", pageCount: 2, pages: [PAGE1, PAGE2], redirectionPageMap: [0, 1] };
      for (const change of [(x: Json) => x.pages.pop(), (x: Json) => delete x.pages, (x: Json) => (x.redirectionPageMap[2] = 0)]) {
        const c = await setup({ content: tablet });
        edit(c, change);
        expect(await append()).toMatchObject({ verified: false, restored: true, reason: "mismatch" });
      }
    });

    it("V9: a read-back with a matching page list and counts stands", async () => {
      const c = await setup({ content: full });
      edit(c, () => undefined);
      expect(await append()).toMatchObject({ verified: true, restored: false });
    });

    it("V1: an unreadable read-back restores the document line", async () => {
      const c = await setup();
      const before = c.root().find((r) => r.id === ROLL)!.hash;
      tamper(c, () => Buffer.from("tampered"));
      const res = await append();
      expect(res).toMatchObject({ verified: false, restored: true, reason: "error" });
      expect(c.root().find((r) => r.id === ROLL)!.hash).toBe(before);
      expect(events("verify_failed")).toHaveLength(1);
      expect(events("restored")).toHaveLength(1);
    });

    it("V10: a read-back .content that is not JSON restores", async () => {
      const c = await setup();
      let hash = "";
      c.state.intercept = (req) => {
        if (req.method === "PUT" && req.headers.get("rm-filename") === `${ROLL}.content`) hash = sha256(req.body);
        if (req.method === "GET" && hash && req.url.endsWith(`/${hash}`)) return new Response("not json");
        return undefined;
      };
      expect(await append()).toMatchObject({ verified: false, restored: true, reason: "error" });
    });

    it("V2: a read-back with the wrong page count restores", async () => {
      const c = await setup();
      const old = await pdfBytes([[300, 400], [200, 500]]);
      tamper(c, () => old);
      expect(await append()).toMatchObject({ verified: false, restored: true, reason: "mismatch" });
    });

    it("V3: a document the tablet changed after our commit is not restored", async () => {
      const c = await setup();
      const inked = devicePage({ strokes: [[{ x: 0, y: 0 }, { x: 4, y: 0 }]] });
      c.state.intercept = (req, n) => {
        if (req.method === "GET" && req.url === ROOT_GET_URL && n === 3) c.tabletWrite(ROLL, rm1, inked);
        return undefined;
      };
      expect(await append()).toMatchObject({ verified: false, restored: false, reason: "doc_changed" });
      expect(c.file(ROLL, rm1).equals(inked)).toBe(true);
    });

    it("V5: a read-back that fails once is retried and the append stands", async () => {
      const c = await setup();
      let n = 0;
      tamper(c, () => (n++ ? c.file(ROLL, `${ROLL}.pdf`) : Buffer.from("tampered")));
      expect(await append()).toMatchObject({ verified: true, restored: false, restoreVerified: null });
      expect(n).toBe(2);
    });

    it("V6: a read-back that fails twice restores and reports restoreVerified", async () => {
      const c = await setup();
      tamper(c, () => Buffer.from("tampered"));
      expect(await append()).toMatchObject({ verified: false, restored: true, restoreVerified: true, reason: "error" });
    });

    it("V4: a failed restore is logged", async () => {
      const c = await setup();
      tamper(c, () => Buffer.from("tampered"));
      const real = c.state.intercept!;
      c.state.intercept = (req, n) => {
        const faked = real(req, n);
        if (faked) delete process.env.BLOB_STORE_ID;
        return faked;
      };
      expect(await append()).toMatchObject({ verified: false, restored: false });
      expect(events("restore_failed")).toHaveLength(1);
    });
  });
});
