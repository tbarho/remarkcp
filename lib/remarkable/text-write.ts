import { isDeepStrictEqual } from "node:util";
import { RemarkableError } from ".";
import { RmError, parseRm, strokesToSvg, type RmPage, type RmText } from "../rm";
import { layoutRootText, textBox } from "../rm/text";
import { nonWhitePixels } from "../rm/png";
import { encodeRootTextAppend, scanV6, type Scan } from "../rm/write";
import { assertAllowed, type Snapshot } from "./backup";
import {
  MARGIN,
  PAD,
  PAGE_H,
  PAGE_W,
  ROW_STEP,
  authorFor,
  invalid,
  obstacles,
  writePage,
  type Bbox,
  type Rect,
  type Region,
} from "./stroke-write";

export const MAX_TEXT = 1000;
export const MAX_PARAGRAPHS = 30;
// The tablet's own text frame, centred on a 1404 wide page.
const FRAME_X = -468;
const FRAME_Y = 234;
const FRAME_WIDTH = 936;
const BODY = 1;
// One body line: the device may place or wrap the text a line off our metrics, so default
// placement keeps this much clear of ink above and below the box.
const LINE_SLACK = 70;

export type TextInput = { id: string; page: number; text: string; expectedPageHash?: string; region?: Region };

// Printable ASCII and newline only: rmscene writes is_ascii = 1 and counts bytes, while CRDT
// character ids count characters, so anything else could put later ids inside the run.
export function checkPageText(raw: string): string {
  // positions are counted in what the caller sent, before line ends are normalised
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c !== 0x0a && c !== 0x0d && (c < 0x20 || c > 0x7e)) throw invalid(`unsupported character at position ${i}`);
  }
  const text = raw.replace(/\r\n?/g, "\n").trimEnd();
  if (!text || text.length > MAX_TEXT) throw invalid(`text must be 1 to ${MAX_TEXT} characters`);
  if (text.split("\n").length > MAX_PARAGRAPHS) throw invalid(`text has more than ${MAX_PARAGRAPHS} paragraphs`);
  return text;
}

function rootText(text: string, pos: { x: number; y: number; width: number }): RmText {
  return { ...pos, width: Math.fround(pos.width), paragraphs: text.split("\n").map((t) => ({ style: BODY, text: t })) };
}

function hits(box: Bbox, rects: Rect[], slack = 0): boolean {
  const v = PAD + slack;
  return rects.some(
    (r) => box.x - PAD < r.x1 && box.x + box.width + PAD > r.x0 && box.y - v < r.y1 && box.y + box.height + v > r.y0,
  );
}

// Page units: x centred on 0, y down from the top. pos_y is where the tablet's frame starts.
export function placeRootText(
  text: string,
  parsed: RmPage,
  paper: Scan["paper"],
  region?: Region,
): { text: RmText; bbox: Bbox; lines: number } {
  const W = Math.min(paper?.w ?? PAGE_W, PAGE_W);
  const H = Math.min(paper?.h ?? PAGE_H, PAGE_H);
  const rects = obstacles(parsed.strokes);
  const at = (x: number, y: number, width: number) => {
    const t = rootText(text, { x, y, width });
    const lines = layoutRootText(t);
    return { t, lines, box: textBox(lines)! };
  };
  if (region) {
    if (region.x < -W / 2 || region.x + region.width > W / 2 || region.y < 0 || region.y + region.height > H) {
      throw invalid("region is outside the page");
    }
    // the box top sits a fixed distance below pos_y, so one layout at y = 0 gives pos_y
    const top = at(region.x, 0, region.width).box.y;
    const got = at(region.x, region.y - top, region.width);
    if (got.box.height > region.height || got.box.width > region.width) throw invalid("text does not fit the region");
    if (hits(got.box, rects)) throw invalid("region overlaps existing ink");
    return { text: got.t, bbox: pad(got.box), lines: got.lines.length };
  }
  for (let y = FRAME_Y; ; y += ROW_STEP) {
    const got = at(FRAME_X, y, FRAME_WIDTH);
    if (got.box.y + got.box.height > H - MARGIN) break;
    if (!hits(got.box, rects, LINE_SLACK)) return { text: got.t, bbox: pad(got.box), lines: got.lines.length };
  }
  throw invalid("no empty space on page; pass region");
}

function pad(b: Bbox): Bbox {
  return { x: b.x - PAD, y: b.y - PAD, width: b.width + 2 * PAD, height: b.height + 2 * PAD };
}

type Built = {
  orig: Buffer;
  next: Buffer;
  parsed: RmPage;
  expected: RmText;
  chars: number;
  lines: number;
  bbox: Bbox;
  nonWhiteBefore: number;
  authorSource: "content" | "lines";
};

async function buildText(snap: Snapshot, rmId: string, text: string, input: TextInput): Promise<Built> {
  try {
    const orig = snap.bytes.get(rmId)!;
    const scan = scanV6(orig);
    if (scan.hasRootText) {
      throw invalid("page already has typed text; write_page_text only adds text to a page without any");
    }
    const { author, source: authorSource } = authorFor(scan, snap.content);
    const parsed = parseRm(orig);
    const place = placeRootText(text, parsed, scan.paper, input.region);
    const nonWhiteBefore = await nonWhitePixels(strokesToSvg(parsed.strokes, undefined, parsed.rootText));
    const { x, y, width } = place.text;
    const tail = encodeRootTextAppend(author, scan.maxCounter + 1, text, { x, y, width });
    const next = Buffer.concat([orig, tail]);
    const back = parseRm(next);
    if (!isDeepStrictEqual(back.strokes, parsed.strokes) || !isDeepStrictEqual(back.rootText, place.text)) {
      throw new RemarkableError("unavailable", 0, "encode self-check failed");
    }
    scanV6(next);
    return {
      orig,
      next,
      parsed,
      expected: place.text,
      chars: text.length,
      lines: place.lines,
      bbox: place.bbox,
      nonWhiteBefore,
      authorSource,
    };
  } catch (err) {
    if (err instanceof RemarkableError) throw err;
    if (err instanceof RmError) throw invalid("unsupported page");
    throw new RemarkableError("unavailable", 0, "render failed");
  }
}

function checkBack(back: Buffer, b: Built): { ok: boolean; svg: () => string } {
  const page = parseRm(back);
  return {
    ok: isDeepStrictEqual(page.strokes, b.parsed.strokes) && isDeepStrictEqual(page.rootText, b.expected),
    svg: () => strokesToSvg(page.strokes, undefined, page.rootText),
  };
}

export async function writePageText(input: TextInput) {
  assertAllowed(input.id);
  const text = checkPageText(input.text);
  return writePage(
    "write_page_text",
    input,
    (snap, rmId) => buildText(snap, rmId, text, input),
    checkBack,
    (b) => ({
      chars: b.chars,
      paragraphs: b.expected.paragraphs.length,
      lines: b.lines,
      pos: { x: b.expected.x, y: b.expected.y, width: b.expected.width },
      bbox: b.bbox,
      authorSource: b.authorSource,
    }),
  );
}
