import { layoutRootText, textBox } from "./text";

export class RmError extends Error {
  readonly code = "unavailable" as const;
  constructor(message = "unavailable") {
    super(message);
    this.name = "RmError";
  }
}

export type RmHighlight = { text: string; color: string };

export type RmPoint = {
  x: number;
  y: number;
  speed: number;
  direction: number;
  width: number;
  pressure: number;
};

export type RmStroke = {
  tool: number;
  color: string;
  thickness: number;
  points: RmPoint[];
};

export type RmParagraph = { style: number; text: string };
export type RmText = { x: number; y: number; width: number; paragraphs: RmParagraph[] };

export type RmPage = {
  text: string;
  highlights: RmHighlight[];
  strokes: RmStroke[];
  rootText: RmText | null;
};

// v3/v5 per sources: rmrl lines.py, ax3l/lines-are-beautiful; 10 space padding.
const HEADER = /^reMarkable \.lines file, version=([356]) {10}$/;
const HEADER_LEN = 43;
const END = "0:0";
const COLORS = [
  "black",
  "grey",
  "white",
  "yellow",
  "green",
  "pink",
  "blue",
  "red",
  "grey",
  "yellow",
  "green",
  "cyan",
  "magenta",
  "yellow",
];

function fail(): never {
  throw new RmError();
}

export class Cur {
  constructor(
    private readonly b: Uint8Array,
    private i = 0,
    private readonly end = b.length,
  ) {}

  get left(): number {
    return this.end - this.i;
  }

  private need(n: number): void {
    if (n < 0 || this.i + n > this.end) fail();
  }

  u8(): number {
    this.need(1);
    return this.b[this.i++];
  }

  u16(): number {
    this.need(2);
    const v = new DataView(
      this.b.buffer,
      this.b.byteOffset + this.i,
      2,
    ).getUint16(0, true);
    this.i += 2;
    return v;
  }

  u32(): number {
    this.need(4);
    const v = new DataView(
      this.b.buffer,
      this.b.byteOffset + this.i,
      4,
    ).getUint32(0, true);
    this.i += 4;
    return v;
  }

  f32(): number {
    this.need(4);
    const v = new DataView(
      this.b.buffer,
      this.b.byteOffset + this.i,
      4,
    ).getFloat32(0, true);
    this.i += 4;
    return v;
  }

  f64(): number {
    this.need(8);
    const v = new DataView(
      this.b.buffer,
      this.b.byteOffset + this.i,
      8,
    ).getFloat64(0, true);
    this.i += 8;
    return v;
  }

  bytes(n: number): Uint8Array {
    this.need(n);
    const slice = this.b.subarray(this.i, this.i + n);
    this.i += n;
    return slice;
  }

  varuint(): number {
    let n = 0;
    let mul = 1;
    for (let k = 0; k < 8; k++) {
      const x = this.u8();
      n += (x & 0x7f) * mul;
      if (!(x & 0x80)) return n;
      mul *= 128;
    }
    fail();
  }

  crdt(): [number, number] {
    return [this.u8(), this.varuint()];
  }

  tag(): { index: number; type: number } {
    const x = this.varuint();
    return { index: Math.floor(x / 16), type: x & 0xf };
  }

  peekTag(): { index: number; type: number } | null {
    const saved = this.i;
    try {
      return this.tag();
    } catch {
      return null;
    } finally {
      this.i = saved;
    }
  }

  expect(index: number, type: number): void {
    const tag = this.tag();
    if (tag.index !== index || tag.type !== type) fail();
  }

  has(index: number, type: number): boolean {
    const tag = this.peekTag();
    return tag !== null && tag.index === index && tag.type === type;
  }

  id(index: number): [number, number] {
    this.expect(index, 0xf);
    return this.crdt();
  }

  taggedU32(index: number): number {
    this.expect(index, 0x4);
    return this.u32();
  }

  taggedF32(index: number): number {
    this.expect(index, 0x4);
    return this.f32();
  }

  taggedF64(index: number): number {
    this.expect(index, 0x8);
    return this.f64();
  }

  optU32(index: number): number | null {
    return this.has(index, 0x4) ? this.taggedU32(index) : null;
  }

  sub(index: number): Cur {
    this.expect(index, 0xc);
    return new Cur(this.bytes(this.u32()));
  }

  optSub(index: number): Cur | null {
    return this.has(index, 0xc) ? this.sub(index) : null;
  }

  str(index: number): { text: string; fmt: number | null } {
    const inner = this.sub(index);
    const n = inner.varuint();
    inner.u8();
    const text = new TextDecoder().decode(inner.bytes(n));
    const fmt = inner.has(2, 0x4) ? inner.taggedU32(2) : null;
    return { text, fmt };
  }
}

export type Item = {
  id: [number, number];
  left: [number, number];
  right: [number, number];
  deleted: number;
  text: string;
};

function key(id: [number, number]): string {
  return `${id[0]}:${id[1]}`;
}

function readItem(cur: Cur): Item {
  const item = cur.sub(0);
  const id = item.id(2);
  const left = item.id(3);
  const right = item.id(4);
  const deleted = item.taggedU32(5);
  let text = "";
  if (item.has(6, 0xc)) {
    const got = item.str(6);
    if (got.fmt == null) text = got.text;
  }
  return { id, left, right, deleted, text };
}

// What the tablet writes for a page's text frame; blocks without the optional fields get these.
const TEXT_X = -468;
const TEXT_Y = 234;
const TEXT_WIDTH = 936;

export function readRootText(cur: Cur): {
  items: Item[];
  styles: Map<string, number>;
  stamps: [number, number][];
  pos: { x: number; y: number; width: number };
} {
  cur.id(1);
  const body = cur.sub(2);
  const items: Item[] = [];
  const itemWrap = body.optSub(1);
  if (itemWrap) {
    const inner = itemWrap.sub(1);
    const n = inner.varuint();
    for (let i = 0; i < n; i++) items.push(readItem(inner));
  }
  const styles = new Map<string, number>();
  const stamps: [number, number][] = [];
  const fmtWrap = body.optSub(2);
  if (fmtWrap) {
    const inner = fmtWrap.sub(1);
    const n = inner.varuint();
    for (let i = 0; i < n; i++) {
      const char = inner.crdt();
      stamps.push(inner.id(1));
      const style = inner.sub(2);
      style.u8();
      styles.set(key(char), style.u8());
    }
  }
  const at = cur.optSub(3);
  const x = at ? at.f64() : TEXT_X;
  const y = at ? at.f64() : TEXT_Y;
  const width = cur.has(4, 0x4) ? cur.taggedF32(4) : TEXT_WIDTH;
  // a corrupt frame must not stall the wrap or put NaN in the page geometry
  const pos = {
    x: Number.isFinite(x) ? x : TEXT_X,
    y: Number.isFinite(y) ? y : TEXT_Y,
    width: width > 0 && width <= 2 * RM_WIDTH ? width : TEXT_WIDTH,
  };
  return { items, styles, stamps, pos };
}

function hex6(packed: number): string {
  const r = (packed >>> 16) & 0xff;
  const g = (packed >>> 8) & 0xff;
  const b = packed & 0xff;
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, "0")}`;
}

function readGlyph(cur: Cur): RmHighlight | null {
  cur.id(1);
  cur.id(2);
  cur.id(3);
  cur.id(4);
  const deleted = cur.taggedU32(5);
  const value = cur.optSub(6);
  if (deleted || !value) return null;
  if (value.u8() !== 1) return null;
  value.optU32(2);
  value.optU32(3);
  if (!value.has(4, 0x4)) return null;
  const colorId = value.taggedU32(4);
  if (!value.has(5, 0xc)) return null;
  const { text } = value.str(5);
  if (!text) return null;
  value.optSub(6);
  let color = COLORS[colorId] ?? "unknown";
  if (colorId === 9 && value.has(10, 0x4)) color = hex6(value.taggedU32(10));
  return { text, color };
}

function pointSize(version: number): number {
  if (version === 1) return 24;
  if (version === 2) return 14;
  fail();
}

function readPoint(cur: Cur, version: number): RmPoint {
  const x = cur.f32();
  const y = cur.f32();
  if (version === 1) {
    return {
      x,
      y,
      speed: cur.f32() * 4,
      direction: (255 * cur.f32()) / (Math.PI * 2),
      width: Math.round(cur.f32() * 4),
      pressure: cur.f32() * 255,
    };
  }
  const speed = cur.u16();
  const width = cur.u16();
  const direction = cur.u8();
  const pressure = cur.u8();
  return { x, y, speed, direction, width, pressure };
}

function readLine(
  cur: Cur,
  version: number,
  tally: { n: number },
): RmStroke | null {
  cur.id(1);
  cur.id(2);
  cur.id(3);
  cur.id(4);
  const deleted = cur.taggedU32(5);
  const value = cur.optSub(6);
  if (deleted || !value) return null;
  if (value.u8() !== 3) return null;
  const tool = value.taggedU32(1);
  const colorId = value.taggedU32(2);
  const thickness = value.taggedF64(3);
  value.taggedF32(4);
  value.expect(5, 0xc);
  const size = value.u32();
  const psz = pointSize(version);
  if (size % psz !== 0) fail();
  const n = size / psz;
  tally.n += n;
  if (tally.n > MAX_POINTS) throw new RmError("too-many-points");
  const raw = new Cur(value.bytes(size));
  const points: RmPoint[] = [];
  for (let i = 0; i < n; i++) points.push(readPoint(raw, version));
  if (value.has(6, 0xf)) value.id(6);
  if (value.has(7, 0xf)) value.id(7);
  if (tool === 8) return null;
  let color = COLORS[colorId] ?? "unknown";
  if (colorId === 9 && value.has(8, 0x4)) color = hex6(value.taggedU32(8));
  if (tool === 6) color = "white";
  return { tool, color, thickness, points };
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

// Per-point inputs in rmscene units: width / 4 is the drawn width, which already includes the selected size.
function mean(points: RmPoint[], f: (w: number, p: number, s: number, tilt: number) => number): number {
  let sum = 0;
  let n = 0;
  for (const pt of points) {
    const v = f(pt.width / 4, pt.pressure / 255, pt.speed / 4, (Math.abs(pt.direction) * 2 * Math.PI) / 255);
    // a non-finite point is skipped so it cannot poison the stroke's width; negative directions (v1 f32)
    // are folded to positive for every tool, which deviates from rmc for the linear formulas
    if (!Number.isFinite(v)) continue;
    sum += v;
    n++;
  }
  return n ? sum / n : 0;
}

// Widths follow rmc writing_tools.py (page units, one width per stroke: the mean over its points).
export function penStyle(stroke: RmStroke): {
  color: string;
  width: number;
  opacity: number;
} | null {
  const { tool, thickness: t, points } = stroke;
  if (tool === 8) return null;
  let width: number;
  let opacity = 1;
  let color = stroke.color;
  switch (tool) {
    case 0:
    case 12:
      width = mean(points, (w, p, s, tilt) => 0.7 * ((1 + 1.4 * p) * w - 0.5 * tilt - s / 50));
      break;
    case 1:
    case 14:
      width = mean(points, (w, p, s, tilt) =>
        Math.min(0.7 * ((0.8 * t + 0.5 * p) * w - 0.25 * tilt ** 1.8 - (0.6 * s) / 50), 10 * t),
      );
      // rmc gives -0.1 (invisible) to zero-pressure points, which v1-era pages have
      opacity = Math.max(0.3, mean(points, (w, p, s) => clamp01(p - (0.1 * s) / 35) - 0.1));
      break;
    case 2:
    case 15:
      width = mean(points, (w, p, s) => 0.5 + p + w - (0.5 * s) / 50);
      break;
    case 3:
    case 16:
      width = mean(points, (w, p, s, tilt) => w - 0.4 * tilt);
      break;
    case 4:
    case 17:
      width = 1.8 * t;
      break;
    case 5:
    case 18:
      // the device writes w = 30 here; rmc's fixed 15 would halve it
      width = Math.max(15, mean(points, (w) => w));
      opacity = 0.3;
      break;
    case 6:
      width = 2 * t;
      color = "white";
      break;
    case 7:
    case 13:
      width = t * t;
      opacity = 0.7;
      break;
    case 21:
      width = mean(points, (w, p, s, tilt) => (1 + p) * w - 0.3 * tilt);
      break;
    case 23:
      width = 12;
      opacity = 0.1;
      break;
    default:
      width = mean(points, (w) => w);
  }
  if (width <= 0) width = 1;
  return { color, width, opacity };
}

// XML 1.0 forbids these; one of them would fail the whole render.
const XML_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

function xmlText(text: string): string {
  return text
    .replace(XML_FORBIDDEN, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function strokesToSvg(
  strokes: RmStroke[],
  // PDF pages: ink-unit size of the page and its raster, drawn under the strokes
  page: { width: number; height: number; href?: string } = {
    width: RM_WIDTH,
    height: RM_HEIGHT,
  },
  // typed text, drawn under the ink
  text: RmText | null = null,
): string {
  // shortcut: ignore scene group anchors, apply if strokes look shifted off the page
  let n = 0;
  for (const stroke of strokes) n += stroke.points.length;
  if (n > MAX_RENDER_POINTS) throw new RmError("too-large");
  const x0 = page.width / 2;
  // PDF pages: the canvas is the union of the page and the ink, so notes outside the page still show
  let [minX, minY, maxX, maxY] = [-x0, 0, x0, page.height];
  const lines: string[] = [];
  const typed = text ? layoutRootText(text, 2 * page.height) : [];
  const box = textBox(typed);
  if (page.href && box) {
    minX = Math.min(minX, box.x);
    maxX = Math.max(maxX, box.x + box.width);
    minY = Math.min(minY, box.y);
    maxY = Math.max(maxY, box.y + box.height);
  }
  for (const stroke of strokes) {
    const pts = stroke.points.filter(
      (p) => Number.isFinite(p.x) && Number.isFinite(p.y),
    );
    if (!pts.length) continue;
    const style = penStyle({ ...stroke, points: pts });
    if (!style || !Number.isFinite(style.width)) continue;
    if (page.href) {
      const r = style.width / 2;
      for (const p of pts) {
        minX = Math.min(minX, p.x - r);
        maxX = Math.max(maxX, p.x + r);
        minY = Math.min(minY, p.y - r);
        maxY = Math.max(maxY, p.y + r);
      }
    }
    // a tap is one point; a zero-length polyline draws nothing, so repeat it to get a round-cap dot
    const d = (pts.length === 1 ? [pts[0], pts[0]] : pts).map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    lines.push(
      `<polyline points="${d}" fill="none" stroke="${style.color}" stroke-width="${+style.width.toFixed(2)}" stroke-opacity="${+style.opacity.toFixed(2)}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
  }
  // one far-out point must not collapse the page: clip ink beyond a page-sized margin (at least the device frame)
  minX = Math.max(minX, Math.min(-x0 - page.width, -RM_WIDTH));
  maxX = Math.min(maxX, Math.max(x0 + page.width, RM_WIDTH));
  minY = Math.max(minY, Math.min(-page.height, -RM_HEIGHT));
  maxY = Math.min(maxY, Math.max(2 * page.height, 2 * RM_HEIGHT));
  const w = maxX - minX;
  const h = maxY - minY;
  const head = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${minX} ${minY} ${w} ${h}">`,
    `<rect x="${minX}" y="${minY}" width="${w}" height="${h}" fill="white"/>`,
  ];
  if (page.href) {
    head.push(
      `<image x="${-x0}" y="0" width="${page.width}" height="${page.height}" href="${page.href}"/>`,
    );
  }
  for (const l of typed) {
    head.push(
      `<text x="${l.x.toFixed(1)}" y="${l.y.toFixed(1)}" font-family="Liberation Sans" font-size="${l.size.toFixed(2)}" font-weight="${l.bold ? 700 : 400}" fill="black" xml:space="preserve">${xmlText(l.text)}</text>`,
    );
  }
  lines.unshift(...head);
  lines.push("</svg>");
  return lines.join("");
}

const MAX_EXPAND = 1_000_000;
const MAX_POINTS = 2_000_000;
const MAX_RENDER_POINTS = 200_000;
const RM_WIDTH = 1404;
const RM_HEIGHT = 1872;

function expand(items: Item[]): Item[] {
  const out: Item[] = [];
  let total = 0;
  for (const item of items) {
    if (item.deleted > 0) {
      total += item.deleted;
      if (total > MAX_EXPAND) fail();
      let id = item.id;
      let left = item.left;
      for (let i = 0; i < item.deleted; i++) {
        const last = i === item.deleted - 1;
        const next: [number, number] = [id[0], id[1] + 1];
        out.push({
          id,
          left,
          right: last ? item.right : next,
          deleted: 1,
          text: "",
        });
        left = id;
        id = next;
      }
      continue;
    }
    const chars = [...item.text];
    if (!chars.length) {
      out.push(item);
      continue;
    }
    total += chars.length;
    if (total > MAX_EXPAND) fail();
    let id = item.id;
    let left = item.left;
    for (let i = 0; i < chars.length; i++) {
      const last = i === chars.length - 1;
      const next: [number, number] = [id[0], id[1] + 1];
      out.push({
        id,
        left,
        right: last ? item.right : next,
        deleted: 0,
        text: chars[i],
      });
      left = id;
      id = next;
    }
  }
  return out;
}

function isEnd(id: [number, number]): boolean {
  return id[0] === 0 && id[1] === 0;
}

function side(
  id: [number, number],
  which: "left" | "right",
  known: Set<string>,
): string {
  const k = key(id);
  if (isEnd(id) || !known.has(k)) return which === "left" ? "__start" : "__end";
  return k;
}

function rank(node: string): [number, number, number] {
  if (node === "__start") return [0, 0, 0];
  if (node === "__end") return [2, 0, 0];
  const colon = node.indexOf(":");
  return [1, -Number(node.slice(0, colon)), Number(node.slice(colon + 1))];
}

function before(a: string, b: string): boolean {
  const ra = rank(a);
  const rb = rank(b);
  if (ra[0] !== rb[0]) return ra[0] < rb[0];
  if (ra[1] !== rb[1]) return ra[1] < rb[1];
  return ra[2] < rb[2];
}

function insertReady(ready: string[], q: number, node: string): void {
  let i = q;
  while (i < ready.length && before(ready[i], node)) i++;
  ready.splice(i, 0, node);
}

function order(items: Item[]): Item[] {
  const chars = expand(items);
  const byId = new Map<string, Item>();
  const known = new Set<string>();
  for (const item of chars) {
    const k = key(item.id);
    byId.set(k, item);
    known.add(k);
  }
  const graph = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  const nodes = new Set<string>(["__start", "__end"]);
  for (const k of known) nodes.add(k);
  for (const node of nodes) inDegree.set(node, 0);

  const edge = (from: string, to: string): void => {
    const list = graph.get(from);
    if (list) list.push(to);
    else graph.set(from, [to]);
    inDegree.set(to, inDegree.get(to)! + 1);
  };
  for (const item of chars) {
    const k = key(item.id);
    edge(side(item.left, "left", known), k);
    edge(k, side(item.right, "right", known));
  }

  const ready: string[] = [];
  for (const node of nodes) {
    if (inDegree.get(node) === 0) insertReady(ready, 0, node);
  }
  const out: Item[] = [];
  let q = 0;
  let sawEnd = false;
  while (q < ready.length) {
    const node = ready[q++];
    if (node === "__end") {
      sawEnd = true;
      break;
    }
    const item = byId.get(node);
    if (item) out.push(item);
    const deps = graph.get(node);
    if (!deps) continue;
    for (let i = 0; i < deps.length; i++) {
      const dep = deps[i];
      const n = inDegree.get(dep)! - 1;
      inDegree.set(dep, n);
      if (n === 0) insertReady(ready, q, dep);
    }
  }
  if (!sawEnd) fail();
  return out;
}

function wrap(style: number, text: string): string {
  switch (style) {
    case 2:
      return `# ${text}`;
    case 3:
      return `**${text}**`;
    case 4:
    case 5:
      return `- ${text}`;
    case 6:
      return `- [ ] ${text}`;
    case 7:
      return `- [x] ${text}`;
    case 10:
      return `1. ${text}`;
    default:
      return text;
  }
}

function paragraphs(items: Item[], styles: Map<string, number>): RmParagraph[] {
  const paras: RmParagraph[] = [];
  let start = END;
  let buf = "";
  for (const item of order(items)) {
    if (item.deleted || !item.text) continue;
    if (item.text === "\n") {
      paras.push({ style: styles.get(start) ?? 1, text: buf });
      buf = "";
      start = key(item.id);
    } else {
      buf += item.text;
    }
  }
  paras.push({ style: styles.get(start) ?? 1, text: buf });
  return paras;
}

function renderText(paras: RmParagraph[]): string {
  const last = paras.length - 1;
  return paras
    .filter((p, i) => p.text || i < last)
    .map((p) => (p.text ? wrap(p.style, p.text) : ""))
    .join("\n");
}

// v3/v5: u32 layers; per layer u32 strokes; per stroke u32 pen, u32 color,
// u32 unknown, f32 width, (v5: 4 unknown bytes), u32 points; 6 f32 per point.
function readLegacy(cur: Cur, version: number): RmStroke[] {
  const strokes: RmStroke[] = [];
  let total = 0;
  const layers = cur.u32();
  for (let l = 0; l < layers; l++) {
    const count = cur.u32();
    for (let s = 0; s < count; s++) {
      const tool = cur.u32();
      const colorId = cur.u32();
      cur.u32();
      const thickness = cur.f32();
      if (version === 5) cur.u32();
      const n = cur.u32();
      total += n;
      if (total > MAX_POINTS) throw new RmError("too-many-points");
      if (n * 24 > cur.left) fail();
      const points: RmPoint[] = [];
      for (let i = 0; i < n; i++) {
        const p = readPoint(cur, 1);
        // legacy x starts at the left page edge; v6 is centered on x=0
        points.push({ ...p, x: p.x - RM_WIDTH / 2 });
      }
      if (tool === 8) continue;
      const color = tool === 6 ? "white" : (COLORS[colorId] ?? "unknown");
      strokes.push({ tool, color, thickness, points });
    }
  }
  if (cur.left) fail();
  return strokes;
}

export function parseRm(buf: Uint8Array): RmPage {
  if (buf.length < HEADER_LEN) fail();
  const head = new TextDecoder().decode(buf.subarray(0, HEADER_LEN));
  const version = Number(HEADER.exec(head)?.[1]);
  if (!version) fail();
  const cur = new Cur(buf, HEADER_LEN);
  if (version !== 6) {
    return { text: "", highlights: [], strokes: readLegacy(cur, version), rootText: null };
  }
  let text = "";
  const highlights: RmHighlight[] = [];
  const strokes: RmStroke[] = [];
  let rootText: RmText | null = null;
  const tally = { n: 0 };
  while (cur.left > 0) {
    if (cur.left < 8) fail();
    const size = cur.u32();
    const unknown = cur.u8();
    const min = cur.u8();
    const current = cur.u8();
    const type = cur.u8();
    if (unknown !== 0 || min > current) fail();
    const body = new Cur(cur.bytes(size));
    if (type === 0x07) {
      const { items, styles, pos } = readRootText(body);
      const paras = paragraphs(items, styles);
      rootText = { ...pos, paragraphs: paras };
      const piece = renderText(paras);
      text = text ? `${text}\n${piece}` : piece;
    } else if (type === 0x03) {
      const highlight = readGlyph(body);
      if (highlight) highlights.push(highlight);
    } else if (type === 0x05) {
      const stroke = readLine(body, current, tally);
      if (stroke) strokes.push(stroke);
    }
  }
  return { text, highlights, strokes, rootText };
}
