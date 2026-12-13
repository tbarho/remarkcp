import { Cur, RmError, readRootText } from ".";

export type Pt = { x: number; y: number };
export type Id = [number, number];

const HEADER = /^reMarkable \.lines file, version=6 {10}$/;
const HEADER_LEN = 43;
// Block types rmscene 0.8.0 knows; anything else is refused.
const KNOWN = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 13]);
// Fineliner v2 as the tablet writes it: tool, width, scale and pressure.
const TOOL = 17;
const WIDTH = 16;
const SCALE = 2;
const PRESSURE = 90;
const LABEL = "reMarkCP";

export const u8 = (n: number) => Buffer.from([n & 0xff]);

export function u16(n: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeUInt16LE(n);
  return buf;
}

export function u32(n: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(n >>> 0);
  return buf;
}

function f32(n: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeFloatLE(n);
  return buf;
}

function f64(n: number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeDoubleLE(n);
  return buf;
}

export function varuint(n: number): Buffer {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return Buffer.from(out);
}

export const tag = (index: number, type: number) => varuint((index << 4) | type);
export const crdt = (id: Id) => Buffer.concat([u8(id[0]), varuint(id[1])]);
export const taggedId = (index: number, id: Id) => Buffer.concat([tag(index, 0xf), crdt(id)]);
export const taggedU32 = (index: number, n: number) => Buffer.concat([tag(index, 0x4), u32(n)]);
export const taggedBool = (index: number, v: boolean) => Buffer.concat([tag(index, 0x1), u8(v ? 1 : 0)]);
export const sub = (index: number, body: Buffer) => Buffer.concat([tag(index, 0xc), u32(body.length), body]);

export function block(type: number, version: number, body: Buffer): Buffer {
  return Buffer.concat([u32(body.length), u8(0), u8(version), u8(version), u8(type), body]);
}

const item = (parent: Id, id: Id, value: Buffer, left: Id) =>
  Buffer.concat([
    taggedId(1, parent),
    taggedId(2, id),
    taggedId(3, left),
    taggedId(4, [0, 0]),
    taggedU32(5, 0),
    sub(6, value),
  ]);

export type Pen = { tool: number; scale: number; width: number; pressure: number };
const FINELINER: Pen = { tool: TOOL, scale: SCALE, width: WIDTH, pressure: PRESSURE };
// Image pages: fineliner v2 at 0.7, drawn 1.8 * 0.7 = 1.26 units wide (rmc), point width 5 / 4 = 1.25,
// so rows one unit apart just overlap: no gaps between rows, no smear.
export const IMAGE_PEN: Pen = { tool: TOOL, scale: 0.7, width: 5, pressure: PRESSURE };

export function lineBlock(parent: Id, id: Id, points: Pt[], pen: Pen = FINELINER, left: Id = [0, 0]): Buffer {
  const raw = Buffer.concat(
    points.map((p) => Buffer.concat([f32(p.x), f32(p.y), u16(0), u16(pen.width), u8(0), u8(pen.pressure)])),
  );
  const value = Buffer.concat([
    u8(3),
    taggedU32(1, pen.tool),
    taggedU32(2, 0),
    Buffer.concat([tag(3, 0x8), f64(pen.scale)]),
    Buffer.concat([tag(4, 0x4), f32(0)]),
    sub(5, raw),
    taggedId(6, [0, 1]),
  ]);
  return block(0x05, 2, item(parent, id, value, left));
}

// Line blocks only, under an existing layer node: PR 210 append_strokes. Ids are (author, c0 + n).
export function encodeLinesAppend(parent: Id, author: number, c0: number, strokes: Pt[][]): Buffer {
  return Buffer.concat(strokes.map((points, i) => lineBlock(parent, [author, c0 + i], points)));
}

// Blocks that add one new layer "reMarkCP" under the root group, holding the
// strokes, as rmscene 0.8.0 writes them with version 3.1. Ids are (author, c0 + n):
// the layer is c0, its label stamp c0 + 1, the group item c0 + 2, strokes from c0 + 3.
export function encodeLayerAppend(author: number, c0: number, strokes: Pt[][]): Buffer {
  const layer: Id = [author, c0];
  const text = Buffer.from(LABEL);
  return Buffer.concat([
    block(
      0x01,
      1,
      Buffer.concat([taggedId(1, layer), taggedId(2, [0, 0]), taggedBool(3, true), sub(4, taggedId(1, [0, 1]))]),
    ),
    block(
      0x02,
      1,
      Buffer.concat([
        taggedId(1, layer),
        sub(2, Buffer.concat([taggedId(1, [author, c0 + 1]), sub(2, Buffer.concat([varuint(text.length), u8(1), text]))])),
        sub(3, Buffer.concat([taggedId(1, [0, 0]), taggedBool(2, true)])),
      ]),
    ),
    block(
      0x04,
      1,
      Buffer.concat([
        taggedId(1, [0, 1]),
        taggedId(2, [author, c0 + 2]),
        taggedId(3, [0, 0]),
        taggedId(4, [0, 0]),
        taggedU32(5, 0),
        sub(6, Buffer.concat([u8(2), taggedId(2, layer)])),
      ]),
    ),
    encodeLinesAppend(layer, author, c0 + 3, strokes),
  ]);
}

// One RootTextBlock as rmscene 0.8.0 writes it (version 1.1): a single item holding the whole
// text (ASCII, "\n" between paragraphs) with id (author, c0 + 1), and the one PLAIN style entry
// for the 0:0 paragraph stamped (author, c0). Characters take ids c0 + 1 .. c0 + length.
export function encodeRootTextAppend(
  author: number,
  c0: number,
  text: string,
  pos: { x: number; y: number; width: number },
): Buffer {
  const str = Buffer.concat([varuint(text.length), u8(1), Buffer.from(text, "latin1")]);
  const textItem = Buffer.concat([
    taggedId(2, [author, c0 + 1]),
    taggedId(3, [0, 0]),
    taggedId(4, [0, 0]),
    taggedU32(5, 0),
    sub(6, str),
  ]);
  const items = sub(1, sub(1, Buffer.concat([varuint(1), sub(0, textItem)])));
  const style = Buffer.concat([crdt([0, 0]), taggedId(1, [author, c0]), sub(2, Buffer.from([0x11, 1]))]);
  const styles = sub(2, sub(1, Buffer.concat([varuint(1), style])));
  return block(
    0x07,
    1,
    Buffer.concat([
      taggedId(1, [0, 0]),
      sub(2, Buffer.concat([items, styles])),
      sub(3, Buffer.concat([f64(pos.x), f64(pos.y)])),
      Buffer.concat([tag(4, 0x4), f32(pos.width)]),
    ]),
  );
}

const lwwBool = (index: number, v: boolean) => sub(index, Buffer.concat([taggedId(1, [0, 0]), taggedBool(2, v)]));
const lwwString = (index: number, stamp: Id, text: string) => {
  const bytes = Buffer.from(text);
  return sub(index, Buffer.concat([taggedId(1, stamp), sub(2, Buffer.concat([varuint(bytes.length), u8(1), bytes]))]));
};

export function uuidToBytesLe(uuid: string): Buffer {
  const h = uuid.replace(/-/g, "");
  const part = (a: number, b: number) => Buffer.from(h.slice(a, b), "hex");
  return Buffer.concat([part(0, 8).reverse(), part(8, 12).reverse(), part(12, 16).reverse(), part(16, 32)]);
}

// A whole new page in the order the tablet writes one (tests/device-page.ts), fields as rmscene 0.8.0
// writes them: the tablet author registered at its index, page and scene info, the root group (0:1)
// and one layer "Layer 1" (0:11, label stamp 0:12, group item 0:13), then the strokes under the
// layer with ids (author, 14 + n), each one's left id the stroke before it, as a tablet append chains them.
export function encodeNewPage(authorUuid: string, author: number, strokes: Pt[][]): Buffer {
  const layer: Id = [0, 11];
  return Buffer.concat([
    Buffer.from(`reMarkable .lines file, version=6${" ".repeat(10)}`),
    block(0x09, 1, Buffer.concat([varuint(1), sub(0, Buffer.concat([varuint(16), uuidToBytesLe(authorUuid), u16(author)]))])),
    block(0x00, 1, Buffer.concat([taggedId(1, [1, 1]), taggedBool(2, true)])),
    block(0x0a, 1, Buffer.concat([taggedU32(1, 1), taggedU32(2, 0), taggedU32(3, 1), taggedU32(4, 1)])),
    block(
      0x0d,
      1,
      Buffer.concat([
        sub(1, Buffer.concat([taggedId(1, [0, 0]), taggedId(2, layer)])),
        lwwBool(2, true),
        lwwBool(3, true),
        sub(5, Buffer.concat([u32(1404), u32(1872)])),
      ]),
    ),
    block(0x01, 1, Buffer.concat([taggedId(1, layer), taggedId(2, [0, 0]), taggedBool(3, true), sub(4, taggedId(1, [0, 1]))])),
    block(0x02, 1, Buffer.concat([taggedId(1, [0, 1]), lwwString(2, [0, 0], ""), lwwBool(3, true)])),
    block(0x02, 1, Buffer.concat([taggedId(1, layer), lwwString(2, [0, 12], "Layer 1"), lwwBool(3, true)])),
    block(
      0x04,
      1,
      Buffer.concat([
        taggedId(1, [0, 1]),
        taggedId(2, [0, 13]),
        taggedId(3, [0, 0]),
        taggedId(4, [0, 0]),
        taggedU32(5, 0),
        sub(6, Buffer.concat([u8(2), taggedId(2, layer)])),
      ]),
    ),
    ...strokes.map((points, i) => lineBlock(layer, [author, 14 + i], points, IMAGE_PEN, i ? [author, 13 + i] : [0, 0])),
  ]);
}

// The 16-byte author uuid is stored as bytes_le: three groups are byte reversed.
export function uuidFromBytesLe(b: Uint8Array): string {
  const hex = (from: number, to: number, reverse: boolean) => {
    const part = Buffer.from(b.subarray(from, to));
    return (reverse ? part.reverse() : part).toString("hex");
  };
  return [hex(0, 4, true), hex(4, 6, true), hex(6, 8, true), hex(8, 10, false), hex(10, 16, false)].join("-");
}

export type Scan = {
  authors: Map<number, string>;
  maxCounter: number;
  hasRootGroup: boolean;
  // parent of the last line block, PR 210 find_target_layer
  lastLineParent?: Id;
  // max id by (part1, part2) over the line item ids: PR 210 allocate_ids restricted to line items
  maxLineId?: Id;
  hasAuthorBlock: boolean;
  // any RootTextBlock, even an empty or fully deleted one
  hasRootText: boolean;
  paper: { w: number; h: number } | null;
};

function fail(message: string): never {
  throw new RmError(message);
}

// Walks tagged fields, recording every CRDT id. Top-level problems throw. A nested sub
// that is not a tag stream (a string, an array) is skipped. Line points are never walked.
function walk(
  cur: Cur,
  see: (id: Id) => void,
  strict: boolean,
  onSub?: (index: number, body: Cur) => boolean,
  onU32?: (index: number, n: number) => void,
): void {
  try {
    while (cur.left > 0) {
      const { index, type } = cur.tag();
      if (type === 0xf) see(cur.crdt());
      else if (type === 0xc) {
        const body = new Cur(cur.bytes(cur.u32()));
        if (!onSub?.(index, body)) walk(body, see, false);
      } else if (type === 0x4) {
        const n = cur.u32();
        onU32?.(index, n);
      }
      else if (type === 0x8) cur.f64();
      else if (type === 0x1) cur.u8();
      else fail("unsupported");
    }
  } catch (err) {
    if (strict) throw err;
  }
}

// Read-only scan of a v6 page; throws RmError on anything it does not know.
export function scanV6(bytes: Uint8Array): Scan {
  if (bytes.length < HEADER_LEN || !HEADER.test(Buffer.from(bytes.subarray(0, HEADER_LEN)).toString("latin1"))) {
    fail("unsupported");
  }
  const scan: Scan = { authors: new Map(), maxCounter: 0, hasRootGroup: false, hasAuthorBlock: false, hasRootText: false, paper: null };
  const see = ([, n]: Id) => {
    scan.maxCounter = Math.max(scan.maxCounter, n);
  };
  const cur = new Cur(bytes, HEADER_LEN);
  while (cur.left > 0) {
    const size = cur.u32();
    const unknown = cur.u8();
    const min = cur.u8();
    const current = cur.u8();
    const type = cur.u8();
    if (unknown !== 0 || min > current || !KNOWN.has(type)) fail("unsupported");
    const body = new Cur(cur.bytes(size));
    if (type === 0x09) {
      scan.hasAuthorBlock = true;
      const n = body.varuint();
      for (let i = 0; i < n; i++) {
        const entry = body.sub(0);
        if (entry.varuint() !== 16) fail("unsupported");
        const uuid = uuidFromBytesLe(entry.bytes(16));
        scan.authors.set(entry.u16(), uuid);
      }
    } else if (type === 0x07) {
      scan.hasRootText = true;
      const { items, stamps } = readRootText(body);
      for (const it of items) {
        const run = it.deleted || [...it.text].length || 1;
        see([it.id[0], it.id[1] + run - 1]);
      }
      stamps.forEach(see);
    } else if (type === 0x0d) {
      walk(body, see, true, (index, inner) => {
        if (index !== 5) return false;
        scan.paper = { w: inner.u32(), h: inner.u32() };
        return true;
      });
    } else if (type >= 0x03 && type <= 0x08) {
      // scene items: ids 1 to 4, then value sub 6 (a kind byte, then tags; line sub 5 is raw points)
      const seen: Id[] = [];
      const track = (id: Id) => {
        seen.push(id);
        see(id);
      };
      let deleted = 0;
      walk(
        body,
        track,
        true,
        (index, inner) => {
          if (index !== 6) return false;
          inner.u8();
          walk(inner, track, false, (i) => type === 0x05 && i === 5);
          return true;
        },
        (index, n) => {
          if (index === 5) deleted = n;
        },
      );
      if (type === 0x05 && seen.length < 2) fail("unsupported");
      // a deleted run k > 0 covers ids id .. id + k - 1
      if (deleted > 0) see([seen[1][0], seen[1][1] + deleted - 1]);
      if (type === 0x05) {
        scan.lastLineParent = seen[0];
        const [a, b] = seen[1];
        const max = scan.maxLineId;
        if (!max || a > max[0] || (a === max[0] && b > max[1])) scan.maxLineId = [a, b];
      }
    } else {
      let node: Id | undefined;
      walk(body, (id) => {
        node ??= id;
        see(id);
      }, true);
      // a tree node block starts with its node id
      if (type === 0x02 && node?.[0] === 0 && node[1] === 1) scan.hasRootGroup = true;
    }
  }
  if (!scan.hasRootGroup) fail("page has no layer tree; open it on the tablet once");
  return scan;
}
