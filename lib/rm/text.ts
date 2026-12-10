import type { RmText } from ".";

// rmc svg.py draw_text: first baseline is TEXT_TOP_Y + line height below pos_y.
const TEXT_TOP_Y = -88;
const PT = 226 / 72;
const BODY = 7 * PT;
const ASCENT = 0.905;
const DESCENT = 0.212;
const UPEM = 2048;
// the "n" advance, used for anything outside the table
const FALLBACK = 1139;
const BULLET_INDENT = 40;
const DEFAULT_MAX_Y = 2 * 1872;

export type TextLine = {
  x: number;
  y: number;
  size: number;
  bold: boolean;
  text: string;
  width: number;
};

// Liberation Sans advances in 2048 units: printable ASCII from 0x20, then U+2022. From scripts/font-advances.mjs.
const REGULAR = [
  569, 569, 727, 1139, 1139, 1821, 1366, 391, 682, 682, 797, 1196, 569, 682, 569, 569, 1139, 1139, 1139, 1139, 1139,
  1139, 1139, 1139, 1139, 1139, 569, 569, 1196, 1196, 1196, 1139, 2079, 1366, 1366, 1479, 1479, 1366, 1251, 1593,
  1479, 569, 1024, 1366, 1139, 1706, 1479, 1593, 1366, 1593, 1479, 1366, 1251, 1479, 1366, 1933, 1366, 1366, 1251,
  569, 569, 569, 961, 1139, 682, 1139, 1139, 1024, 1139, 1139, 569, 1139, 1139, 455, 455, 1024, 455, 1706, 1139, 1139,
  1139, 1139, 682, 1024, 569, 1139, 1024, 1479, 1024, 1024, 1024, 684, 532, 684, 1196, 717,
];
const BOLD = [
  569, 682, 971, 1139, 1139, 1821, 1479, 487, 682, 682, 797, 1196, 569, 682, 569, 569, 1139, 1139, 1139, 1139, 1139,
  1139, 1139, 1139, 1139, 1139, 682, 682, 1196, 1196, 1196, 1251, 1997, 1479, 1479, 1479, 1479, 1366, 1251, 1593,
  1479, 569, 1139, 1479, 1251, 1706, 1479, 1593, 1366, 1593, 1479, 1366, 1251, 1479, 1366, 1933, 1366, 1366, 1251,
  682, 569, 682, 1196, 1139, 682, 1139, 1251, 1139, 1251, 1139, 682, 1251, 1251, 569, 569, 1139, 569, 1821, 1251, 1251,
  1251, 1251, 797, 1139, 682, 1251, 1139, 1593, 1139, 1139, 1024, 797, 573, 797, 1196, 717,
];

function advance(ch: string, bold: boolean): number {
  const c = ch.codePointAt(0)!;
  const i = c >= 0x20 && c <= 0x7e ? c - 0x20 : c === 0x2022 ? 95 : -1;
  return i < 0 ? FALLBACK : (bold ? BOLD : REGULAR)[i];
}

function measure(text: string, size: number, bold: boolean): number {
  let sum = 0;
  for (const ch of text) sum += advance(ch, bold);
  return (sum / UPEM) * size;
}

type Look = { size: number; bold: boolean; lineHeight: number; indent: number };

function look(style: number): Look {
  switch (style) {
    case 2:
      return { size: 14 * PT, bold: true, lineHeight: 150, indent: 0 };
    case 3:
      return { size: 8 * PT, bold: true, lineHeight: 70, indent: 0 };
    case 4:
    case 6:
    case 7:
      return { size: BODY, bold: false, lineHeight: 35, indent: 0 };
    case 5:
      return { size: BODY, bold: false, lineHeight: 35, indent: BULLET_INDENT };
    default:
      return { size: BODY, bold: false, lineHeight: 70, indent: 0 };
  }
}

function prefix(style: number, counter: number): string {
  switch (style) {
    case 4:
    case 5:
      return "• ";
    case 6:
      return "[ ] ";
    case 7:
      return "[x] ";
    case 10:
      return `${counter}. `;
    default:
      return "";
  }
}

// Greedy wrap at spaces; a word wider than the limit is broken by characters.
function wrap(text: string, limit: number, size: number, bold: boolean): string[] {
  const rows: string[] = [];
  let cur = "";
  for (const [i, first] of text.split(" ").entries()) {
    let word = first;
    const joined = i ? `${cur} ${word}` : word;
    if (measure(joined, size, bold) <= limit) {
      cur = joined;
      continue;
    }
    if (cur) rows.push(cur);
    const chars = [...word];
    while (chars.length > 1 && measure(word, size, bold) > limit) {
      let k = 1;
      while (measure(chars.slice(0, k + 1).join(""), size, bold) <= limit) k++;
      rows.push(chars.slice(0, k).join(""));
      chars.splice(0, k);
      word = chars.join("");
    }
    cur = word;
  }
  rows.push(cur);
  return rows;
}

// Baselines in page units (x centred on 0, y down). Lines below maxY are dropped.
export function layoutRootText(t: RmText, maxY = DEFAULT_MAX_Y): TextLine[] {
  const out: TextLine[] = [];
  let y = t.y + TEXT_TOP_Y;
  let counter = 0;
  for (const para of t.paragraphs) {
    const { size, bold, lineHeight, indent } = look(para.style);
    counter = para.style === 10 ? counter + 1 : 0;
    if (!para.text) {
      y += lineHeight;
      continue;
    }
    const x = t.x + indent;
    for (const text of wrap(prefix(para.style, counter) + para.text, t.width - indent, size, bold)) {
      y += lineHeight;
      if (y <= maxY) out.push({ x, y, size, bold, text, width: measure(text, size, bold) });
    }
  }
  return out;
}

export function textBox(lines: TextLine[]): { x: number; y: number; width: number; height: number } | null {
  if (!lines.length) return null;
  const x0 = Math.min(...lines.map((l) => l.x));
  const x1 = Math.max(...lines.map((l) => l.x + l.width));
  const y0 = Math.min(...lines.map((l) => l.y - ASCENT * l.size));
  const y1 = Math.max(...lines.map((l) => l.y + DESCENT * l.size));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}
