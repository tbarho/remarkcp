const HEADER = Buffer.from("reMarkable .lines file, version=6          ");

function u8(n: number): Buffer {
  return Buffer.from([n & 0xff]);
}

function u32(n: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(n >>> 0);
  return buf;
}

function varuint(n: number): Buffer {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return Buffer.from(out);
}

function tag(index: number, type: number): Buffer {
  return varuint((index << 4) | type);
}

function crdt(id: [number, number]): Buffer {
  return Buffer.concat([u8(id[0]), varuint(id[1])]);
}

function taggedId(index: number, id: [number, number]): Buffer {
  return Buffer.concat([tag(index, 0xf), crdt(id)]);
}

function taggedU32(index: number, n: number): Buffer {
  return Buffer.concat([tag(index, 0x4), u32(n)]);
}

function sub(index: number, body: Buffer): Buffer {
  return Buffer.concat([tag(index, 0xc), u32(body.length), body]);
}

function block(type: number, body: Buffer, current = 1): Buffer {
  return Buffer.concat([
    u32(body.length),
    u8(0),
    u8(0),
    u8(current),
    u8(type),
    body,
  ]);
}

function str(index: number, text: string, fmt?: number): Buffer {
  const bytes = Buffer.from(text, "utf8");
  return sub(
    index,
    Buffer.concat([
      varuint(bytes.length),
      u8(1),
      bytes,
      ...(fmt === undefined ? [] : [taggedU32(2, fmt)]),
    ]),
  );
}

export function skipBlock(type = 0x04, payload = Buffer.from("xxxx")): Buffer {
  return block(type, payload);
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

function u16(n: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeUInt16LE(n);
  return buf;
}

function taggedF32(index: number, n: number): Buffer {
  return Buffer.concat([tag(index, 0x4), f32(n)]);
}

function taggedF64(index: number, n: number): Buffer {
  return Buffer.concat([tag(index, 0x8), f64(n)]);
}

export type WritePoint = {
  x: number;
  y: number;
  speed?: number;
  direction?: number;
  width?: number;
  pressure?: number;
};

function pointV2(p: WritePoint): Buffer {
  return Buffer.concat([
    f32(p.x),
    f32(p.y),
    u16(p.speed ?? 0),
    u16(p.width ?? 8),
    u8(p.direction ?? 0),
    u8(p.pressure ?? 0),
  ]);
}

function pointV1(p: WritePoint): Buffer {
  return Buffer.concat([
    f32(p.x),
    f32(p.y),
    f32((p.speed ?? 0) / 4),
    f32(((p.direction ?? 0) * Math.PI * 2) / 255),
    f32((p.width ?? 8) / 4),
    f32((p.pressure ?? 0) / 255),
  ]);
}

export function writeLine(opts: {
  tool: number;
  color: number;
  thickness?: number;
  points: WritePoint[];
  deleted?: number;
  version?: number;
  // value kind byte, 3 for a line
  kind?: number;
  // bytes appended to the packed points
  pad?: number;
  // tags after the points: 6 id (default), 7 id, 8 rgba
  ids?: (6 | 7)[];
  rgba?: number;
}): Buffer {
  const version = opts.version ?? 2;
  const encode = version === 1 ? pointV1 : pointV2;
  const value = Buffer.concat([
    u8(opts.kind ?? 3),
    taggedU32(1, opts.tool),
    taggedU32(2, opts.color),
    taggedF64(3, opts.thickness ?? 1),
    taggedF32(4, 0),
    sub(5, Buffer.concat([...opts.points.map(encode), Buffer.alloc(opts.pad ?? 0)])),
    ...(opts.ids ?? [6]).map((i) => taggedId(i, [0, 1])),
    ...(opts.rgba === undefined ? [] : [taggedU32(8, opts.rgba)]),
  ]);
  return block(
    0x05,
    Buffer.concat([
      taggedId(1, [0, 1]),
      taggedId(2, [1, 1]),
      taggedId(3, [0, 0]),
      taggedId(4, [0, 0]),
      taggedU32(5, opts.deleted ?? 0),
      ...(opts.deleted ? [] : [sub(6, value)]),
    ]),
    version,
  );
}

export function writeLineClaimedPoints(n: number): Buffer {
  const value = Buffer.concat([
    u8(3),
    taggedU32(1, 4),
    taggedU32(2, 0),
    taggedF64(3, 1),
    taggedF32(4, 0),
    Buffer.concat([tag(5, 0xc), u32(n * 14)]),
    taggedId(6, [0, 1]),
  ]);
  return block(
    0x05,
    Buffer.concat([
      taggedId(1, [0, 1]),
      taggedId(2, [1, 1]),
      taggedId(3, [0, 0]),
      taggedId(4, [0, 0]),
      taggedU32(5, 0),
      sub(6, value),
    ]),
    2,
  );
}

export type WriteItem = {
  id: [number, number];
  left: [number, number];
  right: [number, number];
  text?: string;
  deleted?: number;
  // format tag on the string; parseRm skips such items
  fmt?: number;
};

export function writeRm(
  opts: {
    paragraphs?: { text: string; style?: number }[];
    items?: WriteItem[];
    highlights?: {
      text: string;
      color: number;
      rgba?: [number, number, number, number];
    }[];
    // bytes after the text body of a root text block, see textFrame
    frame?: Buffer;
    extra?: Buffer[];
  } = {},
): Uint8Array {
  const parts: Buffer[] = [HEADER];
  const frame = opts.frame ?? Buffer.alloc(0);
  const rawItems = opts.items;
  if (rawItems?.length) {
    const encoded = rawItems.map((it) => {
      const fields = [
        taggedId(2, it.id),
        taggedId(3, it.left),
        taggedId(4, it.right),
        taggedU32(5, it.deleted ?? 0),
      ];
      if (it.text) fields.push(str(6, it.text, it.fmt));
      return sub(0, Buffer.concat(fields));
    });
    parts.push(
      block(
        0x07,
        Buffer.concat([
          taggedId(1, [0, 0]),
          sub(
            2,
            sub(1, sub(1, Buffer.concat([varuint(rawItems.length), ...encoded]))),
          ),
          frame,
        ]),
      ),
    );
  }
  const paras = opts.paragraphs ?? [];
  if (!rawItems?.length && paras.length) {
    const joined = paras.map((p) => p.text).join("\n");
    const items = sub(
      0,
      Buffer.concat([
        taggedId(2, [1, 1]),
        taggedId(3, [0, 0]),
        taggedId(4, [0, 0]),
        taggedU32(5, 0),
        str(6, joined),
      ]),
    );
    const formats = paras.map((p, i) => {
      let nlIndex = 0;
      if (i > 0) {
        nlIndex = paras
          .slice(0, i)
          .reduce((n, para) => n + para.text.length + 1, 0) - 1;
      }
      const char: [number, number] = i === 0 ? [0, 0] : [1, 1 + nlIndex];
      return Buffer.concat([
        crdt(char),
        taggedId(1, [0, 1]),
        sub(2, Buffer.concat([u8(17), u8(p.style ?? 1)])),
      ]);
    });
    parts.push(
      block(
        0x07,
        Buffer.concat([
          taggedId(1, [0, 0]),
          sub(
            2,
            Buffer.concat([
              sub(1, sub(1, Buffer.concat([varuint(1), items]))),
              sub(
                2,
                sub(1, Buffer.concat([varuint(formats.length), ...formats])),
              ),
            ]),
          ),
          frame,
        ]),
      ),
    );
  }
  for (const highlight of opts.highlights ?? []) {
    const value = Buffer.concat([
      u8(1),
      taggedU32(2, 0),
      taggedU32(3, highlight.text.length),
      taggedU32(4, highlight.color),
      str(5, highlight.text),
      sub(6, varuint(0)),
      ...(highlight.rgba
        ? [
            taggedU32(
              10,
              (highlight.rgba[2] & 0xff) |
                ((highlight.rgba[1] & 0xff) << 8) |
                ((highlight.rgba[0] & 0xff) << 16) |
                ((highlight.rgba[3] & 0xff) << 24),
            ),
          ]
        : []),
    ]);
    parts.push(
      block(
        0x03,
        Buffer.concat([
          taggedId(1, [0, 1]),
          taggedId(2, [1, 1]),
          taggedId(3, [0, 0]),
          taggedId(4, [0, 0]),
          taggedU32(5, 0),
          sub(6, value),
        ]),
      ),
    );
  }
  parts.push(...(opts.extra ?? []));
  return new Uint8Array(Buffer.concat(parts));
}

export type WriteLegacyStroke = {
  tool: number;
  color: number;
  width?: number;
  points: WritePoint[];
  // claimed point count, defaults to points.length
  count?: number;
};

// Pre-v6 page: x in WritePoint is from the left page edge, as on the device.
export function writeLegacyRm(
  version: 3 | 5,
  layers: WriteLegacyStroke[][],
): Uint8Array {
  const parts: Buffer[] = [
    Buffer.from(`reMarkable .lines file, version=${version}          `),
    u32(layers.length),
  ];
  for (const strokes of layers) {
    parts.push(u32(strokes.length));
    for (const s of strokes) {
      parts.push(u32(s.tool), u32(s.color), u32(0), f32(s.width ?? 2));
      if (version === 5) parts.push(u32(0));
      parts.push(u32(s.count ?? s.points.length), ...s.points.map(pointV1));
    }
  }
  return new Uint8Array(Buffer.concat(parts));
}

// pos (sub 3: two f64) and, when given, width (tag 4) of a root text block, as the tablet writes them.
export function textFrame(x: number, y: number, width?: number): Buffer {
  const pos = Buffer.alloc(16);
  pos.writeDoubleLE(x, 0);
  pos.writeDoubleLE(y, 8);
  return Buffer.concat([sub(3, pos), ...(width === undefined ? [] : [Buffer.concat([tag(4, 0x4), f32(width)])])]);
}

// Root text block with no item or format list.
export function emptyRootText(): Buffer {
  return block(0x07, Buffer.concat([taggedId(1, [0, 0]), sub(2, Buffer.alloc(0))]));
}

// Highlight glyph block; each flag drops or changes one field.
export function writeGlyph(opts: {
  text: string;
  color?: number;
  deleted?: boolean;
  noValue?: boolean;
  kind?: number;
  noColor?: boolean;
  noText?: boolean;
}): Buffer {
  const value = Buffer.concat([
    u8(opts.kind ?? 1),
    ...(opts.noColor ? [] : [taggedU32(4, opts.color ?? 0)]),
    ...(opts.noText ? [] : [str(5, opts.text)]),
  ]);
  return block(
    0x03,
    Buffer.concat([
      taggedId(1, [0, 1]),
      taggedId(2, [1, 1]),
      taggedId(3, [0, 0]),
      taggedId(4, [0, 0]),
      taggedU32(5, opts.deleted ? 1 : 0),
      ...(opts.noValue ? [] : [sub(6, value)]),
    ]),
  );
}

// Line block whose first tag is not the expected id(1).
export function badTagLine(): Buffer {
  return block(0x05, taggedU32(1, 0));
}

// Line block whose first varuint runs past 8 bytes.
export function longVaruintLine(): Buffer {
  return block(0x05, Buffer.alloc(9, 0x80));
}
