export class RmError extends Error {
  readonly code = "unavailable" as const;
  constructor() {
    super("unavailable");
    this.name = "RmError";
  }
}

export type RmHighlight = { text: string; color: string };

export type RmPage = { text: string; highlights: RmHighlight[] };

const HEADER = "reMarkable .lines file, version=6";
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

class Cur {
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

type Item = {
  id: [number, number];
  left: [number, number];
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
  item.id(4);
  const deleted = item.taggedU32(5);
  const value = item.optSub(6);
  let text = "";
  if (value) {
    const n = value.varuint();
    value.u8();
    const raw = new TextDecoder().decode(value.bytes(n));
    const fmt = value.has(2, 0x4) ? value.taggedU32(2) : null;
    if (fmt == null) text = raw;
  }
  return { id, left, deleted, text };
}

function readRootText(cur: Cur): { items: Item[]; styles: Map<string, number> } {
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
  const fmtWrap = body.optSub(2);
  if (fmtWrap) {
    const inner = fmtWrap.sub(1);
    const n = inner.varuint();
    for (let i = 0; i < n; i++) {
      const char = inner.crdt();
      inner.id(1);
      const style = inner.sub(2);
      style.u8();
      styles.set(key(char), style.u8());
    }
  }
  return { items, styles };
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
  return { text, color: COLORS[colorId] ?? "unknown" };
}

// shortcut: BFS from left-id END, upgrade if concurrent inserts mis-order
function order(items: Item[]): Item[] {
  const byLeft = new Map<string, Item[]>();
  for (const item of items) {
    const k = key(item.left);
    const list = byLeft.get(k);
    if (list) list.push(item);
    else byLeft.set(k, [item]);
  }
  for (const list of byLeft.values()) {
    list.sort((a, b) => b.id[0] - a.id[0] || a.id[1] - b.id[1]);
  }
  const out: Item[] = [];
  const seen = new Set<string>();
  const queue = [...(byLeft.get(END) ?? [])];
  while (queue.length) {
    const item = queue.shift()!;
    const id = key(item.id);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(item);
    queue.push(...(byLeft.get(id) ?? []));
  }
  for (const item of items) {
    if (!seen.has(key(item.id))) out.push(item);
  }
  return out;
}

function md(style: number): string {
  switch (style) {
    case 2:
      return "# ";
    case 3:
      return "## ";
    case 4:
    case 5:
      return "- ";
    case 6:
      return "- [ ] ";
    case 7:
      return "- [x] ";
    case 10:
      return "1. ";
    default:
      return "";
  }
}

function renderText(items: Item[], styles: Map<string, number>): string {
  const chars: { id: string; ch: string }[] = [];
  for (const item of order(items)) {
    if (item.deleted || !item.text) continue;
    const codes = [...item.text];
    for (let i = 0; i < codes.length; i++) {
      chars.push({ id: `${item.id[0]}:${item.id[1] + i}`, ch: codes[i] });
    }
  }
  const paras: string[] = [];
  let start = END;
  let buf = "";
  for (const { id, ch } of chars) {
    if (ch === "\n") {
      if (buf) paras.push(`${md(styles.get(start) ?? 0)}${buf}`);
      buf = "";
      start = id;
    } else {
      buf += ch;
    }
  }
  if (buf) paras.push(`${md(styles.get(start) ?? 0)}${buf}`);
  return paras.join("\n");
}

export function parseRm(buf: Uint8Array): RmPage {
  if (buf.length < HEADER_LEN) fail();
  const head = new TextDecoder().decode(buf.subarray(0, HEADER_LEN));
  if (!head.startsWith(HEADER) || /[^\u0020]/.test(head.slice(HEADER.length))) {
    fail();
  }
  const cur = new Cur(buf, HEADER_LEN);
  let text = "";
  const highlights: RmHighlight[] = [];
  while (cur.left > 0) {
    if (cur.left < 8) fail();
    const size = cur.u32();
    cur.u8();
    cur.u8();
    cur.u8();
    const type = cur.u8();
    const body = new Cur(cur.bytes(size));
    if (type === 0x07) {
      const { items, styles } = readRootText(body);
      const piece = renderText(items, styles);
      text = text ? `${text}\n${piece}` : piece;
    } else if (type === 0x03) {
      const highlight = readGlyph(body);
      if (highlight) highlights.push(highlight);
    }
  }
  return { text, highlights };
}
