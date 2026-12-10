import { RemarkableError } from "../remarkable";
import type { Pt } from "./write";

// Single-stroke font. Grid: x from 0 to the advance, y 0 = cap top, y 10 = baseline,
// 13 = descender. One flat [x0,y0,x1,y1,...] polyline per stroke, at most 3 per glyph.
export type Glyph = readonly [advance: number, strokes: readonly (readonly number[])[]];

const GLYPHS: Readonly<Record<string, Glyph>> = {
  " ": [5, []],
  A: [8, [[1, 10, 4, 0, 7, 10], [2.2, 6.5, 5.8, 6.5]]],
  B: [8, [[1, 0, 1, 10], [1, 0, 5, 0, 6.5, 1, 6.5, 4, 5, 5, 1, 5], [5, 5, 7, 6, 7, 9, 5.5, 10, 1, 10]]],
  C: [8, [[7, 2, 5.5, 0.3, 3.5, 0, 1.8, 1.2, 1, 3.5, 1, 6.5, 1.8, 8.8, 3.5, 10, 5.5, 9.7, 7, 8]]],
  D: [8, [[1, 0, 1, 10], [1, 0, 4, 0, 6.2, 1.5, 7, 5, 6.2, 8.5, 4, 10, 1, 10]]],
  E: [7, [[6, 0, 1, 0, 1, 10, 6, 10], [1, 5, 5, 5]]],
  F: [7, [[6, 0, 1, 0, 1, 10], [1, 5, 5, 5]]],
  G: [8, [[7, 2, 5.5, 0.3, 3.5, 0, 1.8, 1.2, 1, 3.5, 1, 6.5, 1.8, 8.8, 3.5, 10, 5.5, 9.7, 7, 8, 7, 5.5, 4.5, 5.5]]],
  H: [8, [[1, 0, 1, 10], [7, 0, 7, 10], [1, 5, 7, 5]]],
  I: [4, [[2, 0, 2, 10]]],
  J: [6, [[5, 0, 5, 7.5, 4.2, 9.5, 2.8, 10, 1.3, 9.3, 1, 8]]],
  K: [8, [[1, 0, 1, 10], [7, 0, 1, 6.5], [3, 5, 7, 10]]],
  L: [7, [[1, 0, 1, 10, 6, 10]]],
  M: [9, [[1, 10, 1, 0, 4.5, 7, 8, 0, 8, 10]]],
  N: [8, [[1, 10, 1, 0, 7, 10, 7, 0]]],
  O: [8, [[4, 0, 2, 0.6, 1, 2.5, 1, 7.5, 2, 9.4, 4, 10, 6, 9.4, 7, 7.5, 7, 2.5, 6, 0.6, 4, 0]]],
  P: [8, [[1, 0, 1, 10], [1, 0, 5, 0, 6.8, 1, 7, 3, 6.8, 5, 5, 6, 1, 6]]],
  Q: [8, [[4, 0, 2, 0.6, 1, 2.5, 1, 7.5, 2, 9.4, 4, 10, 6, 9.4, 7, 7.5, 7, 2.5, 6, 0.6, 4, 0], [4.5, 7, 7.5, 11]]],
  R: [8, [[1, 0, 1, 10], [1, 0, 5, 0, 6.8, 1, 7, 3, 6.8, 5, 5, 6, 1, 6], [4, 6, 7, 10]]],
  S: [8, [[7, 2, 5.5, 0.4, 3.5, 0, 1.8, 0.8, 1.3, 2.5, 2.5, 4.3, 5, 5.2, 6.8, 6.2, 7, 8, 5.8, 9.7, 3.5, 10, 1.8, 9.5, 1, 8]]],
  T: [8, [[0.5, 0, 7.5, 0], [4, 0, 4, 10]]],
  U: [8, [[1, 0, 1, 7, 1.8, 9.2, 4, 10, 6.2, 9.2, 7, 7, 7, 0]]],
  V: [8, [[1, 0, 4, 10, 7, 0]]],
  W: [11, [[1, 0, 3, 10, 5.5, 2.5, 8, 10, 10, 0]]],
  X: [8, [[1, 0, 7, 10], [7, 0, 1, 10]]],
  Y: [8, [[1, 0, 4, 5, 7, 0], [4, 5, 4, 10]]],
  Z: [8, [[1, 0, 7, 0, 1, 10, 7, 10]]],
  "0": [7, [[3.5, 0, 1.8, 1, 1, 3.5, 1, 6.5, 1.8, 9, 3.5, 10, 5.2, 9, 6, 6.5, 6, 3.5, 5.2, 1, 3.5, 0]]],
  "1": [6, [[1.5, 2, 3.5, 0, 3.5, 10], [1.5, 10, 5.5, 10]]],
  "2": [7, [[1, 2.5, 1.8, 0.8, 3.5, 0, 5.2, 0.8, 6, 2.5, 5.5, 4.5, 1, 10, 6.3, 10]]],
  "3": [7, [[1, 1.5, 2.5, 0.2, 4.2, 0, 5.8, 1, 5.8, 3, 4.5, 4.5, 2.8, 5, 4.6, 5.4, 6, 6.8, 6, 8.5, 4.5, 9.8, 2.8, 10, 1.2, 9]]],
  "4": [7, [[5, 10, 5, 0, 0.8, 7, 6.5, 7]]],
  "5": [7, [[6, 0, 1.5, 0, 1.2, 4.5, 3, 4, 4.8, 4.3, 6, 5.8, 6, 8, 4.8, 9.6, 3, 10, 1.3, 9.3, 1, 8.3]]],
  "6": [7, [[5.8, 1, 4.5, 0, 3, 0.3, 1.5, 2, 1, 5, 1, 7.5, 1.8, 9.3, 3.5, 10, 5.2, 9.3, 6, 7.5, 5.2, 5.7, 3.5, 5.2, 1.8, 5.8, 1, 7]]],
  "7": [7, [[1, 0, 6, 0, 2.8, 10]]],
  "8": [7, [[3.5, 5, 1.8, 4.2, 1.2, 2.5, 2, 0.8, 3.5, 0, 5, 0.8, 5.8, 2.5, 5.2, 4.2, 3.5, 5, 1.5, 5.8, 1, 7.8, 1.8, 9.4, 3.5, 10, 5.2, 9.4, 6, 7.8, 5.5, 5.8, 3.5, 5]]],
  "9": [7, [[6, 3, 5.2, 4.8, 3.5, 5.5, 1.8, 4.8, 1, 3, 1.8, 0.8, 3.5, 0, 5.2, 0.8, 6, 3, 6, 5.5, 5, 8.5, 3.5, 10, 2, 10, 1, 9]]],
  ".": [3, [[1.5, 9.5, 1.5, 10]]],
  ",": [3, [[1.8, 9.5, 1.8, 10.5, 1, 12]]],
  "!": [3, [[1.5, 0, 1.5, 7], [1.5, 9.5, 1.5, 10]]],
  "?": [7, [[1, 2, 1.8, 0.5, 3.5, 0, 5.2, 0.6, 6, 2.2, 5.5, 4, 3.5, 5.5, 3.5, 7], [3.5, 9.5, 3.5, 10]]],
  "'": [3, [[1.5, 0, 1.5, 3]]],
  '"': [5, [[1.5, 0, 1.5, 3], [3.5, 0, 3.5, 3]]],
  "-": [6, [[1, 5.5, 5, 5.5]]],
  ":": [3, [[1.5, 3.5, 1.5, 4], [1.5, 9.5, 1.5, 10]]],
  ";": [3, [[1.5, 3.5, 1.5, 4], [1.8, 9.5, 1.8, 10.5, 1, 12]]],
  "(": [4, [[3, 0, 1.5, 3, 1, 5, 1.5, 7, 3, 10]]],
  ")": [4, [[1, 0, 2.5, 3, 3, 5, 2.5, 7, 1, 10]]],
  "/": [6, [[5, 0, 1, 10]]],
};

const SMALL = 0.7;
export const MAX_TEXT = 60;
const STEP = 4;
export const SCALE = 5;
const LINE = 16 * SCALE;

// Trimmed text if it is non-empty, at most 60 characters and in the character set.
export function checkText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_TEXT) {
    throw new RemarkableError("invalid_input", 0, `text must be 1 to ${MAX_TEXT} characters`);
  }
  for (let i = 0; i < trimmed.length; i++) {
    if (!(trimmed[i] in GLYPHS) && !isLower(trimmed[i])) {
      throw new RemarkableError("invalid_input", 0, `unsupported character at position ${i}`);
    }
  }
  return trimmed;
}

const isLower = (ch: string) => ch >= "a" && ch <= "z";

function glyph(ch: string): { advance: number; strokes: Pt[][] } {
  // lowercase letters are small capitals: the capital scaled about the baseline
  const k = isLower(ch) ? SMALL : 1;
  const [advance, raw] = GLYPHS[isLower(ch) ? ch.toUpperCase() : ch];
  const strokes = raw.map((s) => {
    const pts: Pt[] = [];
    for (let i = 0; i < s.length; i += 2) pts.push({ x: s[i] * k, y: 10 - (10 - s[i + 1]) * k });
    return pts;
  });
  return { advance: advance * k, strokes };
}

// Splits a polyline so consecutive points are at most STEP units apart.
function densify(points: Pt[]): Pt[] {
  const out: Pt[] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / STEP));
    for (let k = 1; k <= n; k++) out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
  }
  return out;
}

// Strokes in page units relative to the block's top left corner. Wraps at spaces and
// hard breaks a word longer than a line. Throws if even one glyph is wider than maxWidth.
export function layoutText(text: string, maxWidth: number): { strokes: Pt[][]; width: number; height: number } {
  const strokes: Pt[][] = [];
  let x = 0;
  let row = 0;
  let width = 0;
  const widthOf = (word: string) => [...word].reduce((sum, ch) => sum + glyph(ch).advance * SCALE, 0);
  const draw = (ch: string) => {
    const g = glyph(ch);
    for (const s of g.strokes) {
      strokes.push(densify(s.map((p) => ({ x: x + p.x * SCALE, y: row * LINE + p.y * SCALE }))));
    }
    x += g.advance * SCALE;
  };
  const newLine = () => {
    width = Math.max(width, x);
    x = 0;
    row++;
  };
  for (const word of text.split(/( +)/)) {
    if (word.trim() === "") {
      if (x + widthOf(" ") <= maxWidth) draw(" ");
      continue;
    }
    if (x > 0 && x + widthOf(word) > maxWidth) newLine();
    for (const ch of word) {
      const advance = glyph(ch).advance * SCALE;
      if (advance > maxWidth) throw new RemarkableError("invalid_input", 0, "text does not fit");
      if (x > 0 && x + advance > maxWidth) newLine();
      draw(ch);
    }
  }
  width = Math.max(width, x);
  return { strokes, width, height: row * LINE + 13 * SCALE };
}
