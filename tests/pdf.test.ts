import { PDFDocument } from "pdf-lib";
import { getDocumentProxy } from "unpdf";
import { describe, expect, it } from "vitest";
import { blocksToPdf, htmlBlocks, markdownBlocks, renderPdf } from "@/lib/remarkable/pdf";

async function pdfText(bytes: Uint8Array): Promise<string[]> {
  const doc = await getDocumentProxy(bytes);
  const pages: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const content = await (await doc.getPage(n)).getTextContent();
    pages.push(
      content.items
        .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""))
        .join("")
        .trim(),
    );
  }
  return pages;
}

describe("htmlBlocks", () => {
  it("maps headings, paragraphs, list items, code and tables to blocks", () => {
    expect(
      htmlBlocks(`<html><head><title>T</title><style>p{}</style></head><body>
        <!-- hidden -->
        <h2 class="x">Plan</h2>
        <p>First   <b>bold</b>
        line<br>second</p>
        <ul><li>one</li><li>two</li></ul>
        <pre><code>
  a  b
</code></pre>
        <table><tr><td>c1</td><td>c2</td></tr></table>
        <script>alert(1)</script>
        <div>a < b</div>
      </body></html>`),
    ).toEqual([
      { kind: "heading", level: 2, text: "Plan" },
      { kind: "text", level: 0, text: "First bold line" },
      { kind: "text", level: 0, text: "second" },
      { kind: "bullet", level: 0, text: "one" },
      { kind: "bullet", level: 0, text: "two" },
      { kind: "code", level: 0, text: "  a  b" },
      { kind: "text", level: 0, text: "c1 c2" },
      { kind: "text", level: 0, text: "a < b" },
    ]);
  });

  it("decodes named and numeric entities and keeps unknown ones", () => {
    expect(
      htmlBlocks("<p>&amp; &LT; &quot;&apos; &#65;&#x42;&#X43; &bogus; &#0; &#x110000;&nbsp;</p>"),
    ).toEqual([{ kind: "text", level: 0, text: "& < \"' ABC &bogus; &#0; &#x110000;" }]);
  });

  it("drops hidden sections case-insensitively and stops at an unclosed one", () => {
    expect(htmlBlocks("<p>a<!--x-->b</p><SCRIPT>z</Script >c<p>İd<!-- open")).toEqual([
      { kind: "text", level: 0, text: "ab" },
      { kind: "text", level: 0, text: "c" },
      { kind: "text", level: 0, text: "İd" },
    ]);
    expect(htmlBlocks("<p>kept</p><style>p{} more")).toEqual([
      { kind: "text", level: 0, text: "kept" },
    ]);
    expect(htmlBlocks("<p>kept</p><title>t</title")).toEqual([
      { kind: "text", level: 0, text: "kept" },
    ]);
  });

  it("normalises CRLF and expands tabs in code", () => {
    expect(htmlBlocks("<p>a\r\nb</p><pre>\r\nif x:\r\n\treturn 1\r</pre>")).toEqual([
      { kind: "text", level: 0, text: "a b" },
      { kind: "code", level: 0, text: "if x:\n    return 1" },
    ]);
  });

  // The old lazy-regex stripper took ~12 s on 140 KB of unclosed <script.
  it.each([
    ["unclosed <script", "<script"],
    ["unclosed comments", "<!--"],
    ["unclosed tags", "<a"],
    ["unterminated closing tags", "<style>x</style"],
  ])("strips 2 MB of %s in linear time", (_label, unit) => {
    const input = unit.repeat(Math.ceil((2 * 1024 * 1024) / unit.length));
    const start = performance.now();
    htmlBlocks(input);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("drops empty blocks", () => {
    expect(htmlBlocks("<p> </p><pre></pre><h1></h1>")).toEqual([]);
  });
});

describe("markdownBlocks", () => {
  it("parses markdown through html blocks", () => {
    expect(markdownBlocks("# Title\n\nSome *text*.\n\n- item\n\n```\nx = 1\n```")).toEqual([
      { kind: "heading", level: 1, text: "Title" },
      { kind: "text", level: 0, text: "Some text." },
      { kind: "bullet", level: 0, text: "item" },
      { kind: "code", level: 0, text: "x = 1" },
    ]);
  });
});

describe("blocksToPdf", () => {
  it("writes a one-page PDF for no blocks", async () => {
    const bytes = await blocksToPdf("Empty", []);
    expect(Buffer.from(bytes.subarray(0, 5)).toString()).toBe("%PDF-");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    expect(doc.getTitle()).toBe("Empty");
  });

  it("wraps long text, breaks long words and adds pages", async () => {
    const long = "word ".repeat(400);
    const bytes = await blocksToPdf("Long", [
      { kind: "heading", level: 6, text: "Small heading" },
      { kind: "text", level: 0, text: long },
      { kind: "text", level: 0, text: "x".repeat(300) },
      { kind: "bullet", level: 0, text: `bullet ${"item ".repeat(30)}` },
      { kind: "code", level: 0, text: "line one\n  line two" },
    ]);
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBeGreaterThan(1);
    const text = (await pdfText(bytes)).join("\n");
    expect(text).toContain("Small heading");
    expect(text).toMatch(/^line one\nline two$/m);
    const xLines = text.split("\n").filter((line) => /^x+$/.test(line));
    expect(xLines.length).toBeGreaterThan(1);
    expect(xLines.join("")).toBe("x".repeat(300));
    expect(text.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      expect.stringMatching(/^- bullet item/),
    ]);
  });

  it("keeps code indentation", async () => {
    const bytes = await renderPdf("Code", "markdown", "```\r\nif x:\r\n    return 1\r\n\tdone\r\n```\r\n");
    const doc = await getDocumentProxy(bytes);
    const items = (await (await doc.getPage(1)).getTextContent()).items.flatMap((item) =>
      "str" in item && item.str.trim() ? [[item.str, item.transform[4] as number] as const] : [],
    );
    const x = Object.fromEntries(items);
    expect(Object.keys(x).sort()).toEqual(["1", "done", "if x:", "return"]);
    // Courier 9pt: four spaces are 21.6pt.
    expect(x.return - x["if x:"]).toBeCloseTo(21.6, 1);
    expect(x.done).toBeCloseTo(x.return, 1);
  });

  it("replaces characters the standard fonts cannot encode", async () => {
    const bytes = await blocksToPdf("Glyphs", [
      { kind: "text", level: 0, text: "café ☃ \u{1F600}" },
    ]);
    expect((await pdfText(bytes))[0]).toBe("café ? ?");
  });
});

describe("renderPdf", () => {
  it.each([
    ["markdown", "# Hi\n\nthere"],
    ["html", "<h1>Hi</h1><p>there</p>"],
  ] as const)("renders %s", async (format, content) => {
    const bytes = await renderPdf("Doc", format, content);
    expect((await pdfText(bytes))[0]).toBe("Hi\nthere");
  });
});
