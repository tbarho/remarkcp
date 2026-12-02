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

function block(type: number, body: Buffer): Buffer {
  return Buffer.concat([u32(body.length), u8(0), u8(0), u8(1), u8(type), body]);
}

function str(index: number, text: string): Buffer {
  const bytes = Buffer.from(text, "utf8");
  return sub(index, Buffer.concat([varuint(bytes.length), u8(1), bytes]));
}

export function skipBlock(type = 0x05, payload = Buffer.from("xxxx")): Buffer {
  return block(type, payload);
}

export type WriteItem = {
  id: [number, number];
  left: [number, number];
  right: [number, number];
  text?: string;
  deleted?: number;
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
    extra?: Buffer[];
  } = {},
): Uint8Array {
  const parts: Buffer[] = [HEADER];
  const rawItems = opts.items;
  if (rawItems?.length) {
    const encoded = rawItems.map((it) => {
      const fields = [
        taggedId(2, it.id),
        taggedId(3, it.left),
        taggedId(4, it.right),
        taggedU32(5, it.deleted ?? 0),
      ];
      if (it.text) fields.push(str(6, it.text));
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
