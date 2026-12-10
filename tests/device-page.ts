import {
  block,
  lineBlock,
  sub,
  taggedBool,
  taggedId,
  taggedU32,
  u16,
  u32,
  u8,
  varuint,
  type Pt,
} from "@/lib/rm/write";
import { writeRm } from "./rm-write";
import { sha256, type Seed } from "./fake-cloud";

export const HEADER = Buffer.from("reMarkable .lines file, version=6          ");
export const AUTHOR = "9f1c2a3b-4d5e-4f60-8a7b-0c1d2e3f4a5b";
export const DOC = "30000000-0000-0000-0000-000000000000";
export const OTHER = "70000000-0000-0000-0000-000000000000";
export const PAGE1 = "50000000-0000-0000-0000-000000000001";
export const PAGE2 = "50000000-0000-0000-0000-000000000002";
export const PAGE3 = "50000000-0000-0000-0000-000000000003";

export function uuidToLe(uuid: string): Buffer {
  const h = uuid.replace(/-/g, "");
  const part = (a: number, b: number) => Buffer.from(h.slice(a, b), "hex");
  return Buffer.concat([part(0, 8).reverse(), part(8, 12).reverse(), part(12, 16).reverse(), part(16, 32)]);
}

const str = (index: number, text: string) =>
  sub(index, Buffer.concat([varuint(text.length), u8(1), Buffer.from(text)]));

// Blocks in the order the tablet writes them, with one layer "Layer 1" (0:11).
export function devicePage(
  opts: {
    uuid?: string;
    author?: number;
    // author part of the stroke line ids
    lineAuthor?: number;
    noAuthorBlock?: boolean;
    strokes?: Pt[][];
    paper?: [number, number];
    text?: string;
    noRoot?: boolean;
    authorLength?: number;
    extra?: Buffer[];
  } = {},
): Buffer {
  const entry = Buffer.concat([
    varuint(opts.authorLength ?? 16),
    uuidToLe(opts.uuid ?? AUTHOR),
    u16(opts.author ?? 1),
  ]);
  const [w, h] = opts.paper ?? [1404, 1872];
  const parts = [
    HEADER,
    ...(opts.noAuthorBlock ? [] : [block(0x09, 1, Buffer.concat([varuint(1), sub(0, entry)]))]),
    block(0x00, 1, Buffer.concat([taggedId(1, [1, 1]), taggedBool(2, true)])),
    block(0x0a, 1, Buffer.concat([taggedU32(1, 1), taggedU32(2, 2), taggedBool(3, false)])),
    block(0x0d, 1, Buffer.concat([sub(1, Buffer.concat([taggedId(1, [0, 0]), taggedId(2, [0, 11])])), sub(5, Buffer.concat([u32(w), u32(h)]))])),
    block(0x01, 1, Buffer.concat([taggedId(1, [0, 11]), taggedId(2, [0, 0]), taggedBool(3, true), sub(4, taggedId(1, [0, 1]))])),
    ...(opts.noRoot ? [] : [block(0x02, 1, taggedId(1, [0, 1]))]),
    block(0x02, 1, Buffer.concat([taggedId(1, [0, 11]), sub(2, Buffer.concat([taggedId(1, [0, 12]), str(2, "Layer 1")]))])),
    block(
      0x04,
      1,
      Buffer.concat([
        taggedId(1, [0, 1]),
        taggedId(2, [0, 13]),
        taggedId(3, [0, 0]),
        taggedId(4, [0, 0]),
        taggedU32(5, 0),
        sub(6, Buffer.concat([u8(2), taggedId(2, [0, 11])])),
      ]),
    ),
    ...(opts.strokes ?? []).map((pts, i) => lineBlock([0, 11], [opts.lineAuthor ?? 1, 20 + i], pts)),
    ...(opts.text ? [writeRm({ paragraphs: [{ text: opts.text }] }).subarray(HEADER.length) as Buffer] : []),
    ...(opts.extra ?? []),
  ];
  return Buffer.concat(parts.map((p) => Buffer.from(p)));
}

export const dot = (x: number, y: number): Pt[] => [{ x, y }, { x: x + 4, y }];
export const bar = (x0: number, x1: number, y: number): Pt[] => {
  const pts: Pt[] = [];
  for (let x = x0; x <= x1; x += 4) pts.push({ x, y });
  return pts;
};

export function notebook(
  opts: {
    id?: string;
    schema?: "3" | "4";
    pages?: Record<string, Uint8Array | undefined>;
    content?: Record<string, unknown>;
    meta?: Record<string, unknown>;
  } = {},
): Seed {
  const id = opts.id ?? DOC;
  const pages = opts.pages ?? { [PAGE1]: devicePage({ strokes: [bar(-300, -100, 400)] }), [PAGE2]: devicePage() };
  const files: Record<string, string | Uint8Array> = {
    [`${id}.content`]: JSON.stringify(
      opts.content ?? {
        fileType: "notebook",
        formatVersion: 2,
        cPages: {
          pages: Object.keys(pages).map((p, i) => ({ id: p, idx: { value: String.fromCharCode(97 + i) } })),
          uuids: [{ first: AUTHOR, second: 1 }],
        },
        unknownKey: 1,
      },
    ),
  };
  for (const [page, bytes] of Object.entries(pages)) if (bytes) files[`${id}/${page}.rm`] = bytes;
  return {
    id,
    meta: opts.meta ?? { visibleName: "Notebook", type: "DocumentType", parent: "" },
    files,
    schema: opts.schema,
  };
}

export const hashOf = (b: Uint8Array) => sha256(Buffer.from(b));
