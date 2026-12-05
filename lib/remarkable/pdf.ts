import { marked } from "marked";
import { PDFDocument, StandardFonts, type PDFFont, type PDFPage } from "pdf-lib";

// reMarkable 2 screen is about 157 x 210 mm.
const PAGE_WIDTH = 445;
const PAGE_HEIGHT = 595;
const MARGIN = 36;
const BODY_SIZE = 11;
const CODE_SIZE = 9;
const HEADING_SIZES = [22, 18, 15, 13, 12, 11];

export type Block = {
  kind: "heading" | "text" | "bullet" | "code";
  level: number;
  text: string;
};

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
    const code =
      name[1].toLowerCase() === "x"
        ? parseInt(name.slice(2), 16)
        : parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

const BLOCK_TAGS = new Set([
  "p", "div", "br", "hr", "blockquote", "tr", "table", "ul", "ol",
  "section", "article", "header", "footer", "dt", "dd",
]);

// Drops comments and script/style/head/title bodies in one forward pass. An
// unclosed one drops the rest of the input. Linear, unlike a lazy regex.
function stripHidden(html: string): string {
  // ASCII-only lowercase keeps indexes aligned with html.
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  const open = /<!--|<(script|style|head|title)\b/g;
  let out = "";
  let from = 0;
  for (let match; (match = open.exec(lower)); ) {
    out += html.slice(from, match.index);
    const tag = match[1];
    const close = lower.indexOf(tag ? `</${tag}` : "-->", open.lastIndex);
    const end = close < 0 ? -1 : tag ? lower.indexOf(">", close) + 1 : close + 3;
    if (end <= 0) return out;
    from = open.lastIndex = end;
  }
  return out + html.slice(from);
}

export function htmlBlocks(html: string): Block[] {
  const cleaned = stripHidden(html.replace(/\r\n?/g, "\n"));
  const blocks: Block[] = [];
  let current: Block = { kind: "text", level: 0, text: "" };

  const flush = (next: Block) => {
    const text =
      current.kind === "code"
        ? current.text.replace(/^\n|\n$/g, "").replace(/\t/g, "    ")
        : current.text.replace(/\s+/g, " ").trim();
    if (text) blocks.push({ ...current, text });
    current = next;
  };
  const body = () => ({ kind: "text" as const, level: 0, text: "" });

  for (const match of cleaned.matchAll(/<(\/?)([a-z][a-z0-9]*)[^<>]*>|([^<]+|<)/gi)) {
    const [, closing, rawTag, text] = match;
    if (text !== undefined) {
      current.text += decodeEntities(text);
      continue;
    }
    const tag = rawTag.toLowerCase();
    const heading = /^h([1-6])$/.exec(tag);
    if (tag === "pre") {
      flush(closing ? body() : { kind: "code", level: 0, text: "" });
    } else if (heading) {
      flush(closing ? body() : { kind: "heading", level: Number(heading[1]), text: "" });
    } else if (tag === "li") {
      flush(closing ? body() : { kind: "bullet", level: 0, text: "" });
    } else if (BLOCK_TAGS.has(tag)) {
      flush(body());
    } else if (tag === "td" || tag === "th") {
      current.text += " ";
    }
  }
  flush(body());
  return blocks;
}

export function markdownBlocks(markdown: string): Block[] {
  return htmlBlocks(marked.parse(markdown, { async: false }));
}

type Style = { font: PDFFont; size: number; indent: number; before: number };

function encodable(font: PDFFont, text: string): string {
  const supported = new Set(font.getCharacterSet());
  return Array.from(text, (ch) =>
    ch === "\n" || supported.has(ch.codePointAt(0)!) ? ch : "?",
  ).join("");
}

function breakWord(word: string, fits: (s: string) => boolean): string[] {
  const parts: string[] = [];
  let part = "";
  for (const ch of word) {
    if (part && !fits(part + ch)) {
      parts.push(part);
      part = "";
    }
    part += ch;
  }
  parts.push(part);
  return parts;
}

// Code wraps by character so leading whitespace survives; prose wraps by word.
function wrap(text: string, font: PDFFont, size: number, width: number, code: boolean): string[] {
  const fits = (s: string) => font.widthOfTextAtSize(s, size) <= width;
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (code) {
      lines.push(...breakWord(paragraph, fits));
      continue;
    }
    let line = "";
    for (const word of paragraph.split(" ")) {
      const candidate = line ? `${line} ${word}` : word;
      if (fits(candidate)) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      const pieces = breakWord(word, fits);
      line = pieces.pop()!;
      lines.push(...pieces);
    }
    lines.push(line);
  }
  return lines;
}

export async function blocksToPdf(title: string, blocks: Block[]): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  pdf.setProducer("remarkcp");
  pdf.setCreator("remarkcp");
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const mono = await pdf.embedFont(StandardFonts.Courier);

  let page: PDFPage = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  let y = PAGE_HEIGHT - MARGIN;
  const width = PAGE_WIDTH - 2 * MARGIN;

  for (const block of blocks) {
    const style: Style =
      block.kind === "heading"
        ? { font: bold, size: HEADING_SIZES[block.level - 1], indent: 0, before: 10 }
        : block.kind === "code"
          ? { font: mono, size: CODE_SIZE, indent: 8, before: 6 }
          : { font: regular, size: BODY_SIZE, indent: block.kind === "bullet" ? 12 : 0, before: 6 };
    const leading = style.size * 1.3;
    const text = encodable(style.font, block.text);
    y -= style.before;
    wrap(text, style.font, style.size, width - style.indent, block.kind === "code").forEach((line, i) => {
      if (y - leading < MARGIN) {
        page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
        y = PAGE_HEIGHT - MARGIN;
      }
      y -= leading;
      if (block.kind === "bullet" && i === 0) {
        page.drawText("-", { x: MARGIN + 2, y, size: style.size, font: style.font });
      }
      page.drawText(line, { x: MARGIN + style.indent, y, size: style.size, font: style.font });
    });
  }
  return pdf.save();
}

export function renderPdf(
  title: string,
  format: "markdown" | "html",
  content: string,
): Promise<Uint8Array> {
  return blocksToPdf(
    title,
    format === "markdown" ? markdownBlocks(content) : htmlBlocks(content),
  );
}
