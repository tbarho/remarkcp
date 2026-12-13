import type { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import { backupDocument, restoreDocument } from "../../lib/remarkable/backup";
import { addImagePage } from "../../lib/remarkable/page-add";
import { MAX_PNG_BASE64 } from "../../lib/rm/image";
import { writePageStrokes } from "../../lib/remarkable/stroke-write";
import { writePageText } from "../../lib/remarkable/text-write";
import { toolError, toolResult } from "./results";

type Server = Parameters<Parameters<typeof createMcpHandler>[0]>[0];

const id = z.string().min(1).max(80);
const num = z.number().finite();

async function run<T>(fn: () => Promise<T>) {
  try {
    return toolResult(await fn());
  } catch (err) {
    return toolError(err);
  }
}

export function registerStrokeTools(server: Server): void {
  server.registerTool(
    "backup_document",
    {
      description:
        "Save a notebook (root line, index and every file) to private Vercel Blob. id is required and must be listed in REMARKCP_STROKE_WRITE_IDS. Returns {backupId, rootHash, generation, docSchemaHash, pages: [{page, pageId, rmHash, strokes}]}.",
      inputSchema: z.object({ id }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ id }) => run(() => backupDocument(id)),
  );

  server.registerTool(
    "write_page_strokes",
    {
      description:
        "Draw text as black fineliner strokes on the page's existing ink layer (default), in empty space or in region, never over existing ink. id (listed in REMARKCP_STROKE_WRITE_IDS), page (1-based) and text (at most 60 characters: letters, digits, space, . , ! ? ' \" - : ; ( ) /) are required. Optional layer: \"existing\" (default, appends line blocks to the page's last ink layer, refuses a page with no ink) or \"new\" (adds a reMarkCP layer; unproven on devices, avoid). Callers should pass expectedPageHash, the rmHash from backup_document: a different current page aborts, and a retried call cannot write twice. Optional region {x, y, width, height} in page units (x centred on 0, y down from the top). Every call backs up first, retries up to 3 attempts on a root or page change, verifies the page after the commit and restores the document on failure. Returns hashes, stroke counts, nonWhiteBefore and nonWhiteAfter, backupId, attempts, verified, restored, restoreVerified (null when no restore ran), the layer used and the text's bbox.",
      inputSchema: z.object({
        id,
        page: z.number().int().min(1).max(10000),
        text: z.string().min(1).max(60),
        layer: z.enum(["existing", "new"]).optional(),
        expectedPageHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
        region: z.object({ x: num, y: num, width: num.positive(), height: num.positive() }).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    (input) => run(() => writePageStrokes(input)),
  );

  server.registerTool(
    "write_page_text",
    {
      description:
        "Add native typed text (editable on the tablet) to a notebook page that has no typed text yet; a page that already has any is refused. id (listed in REMARKCP_STROKE_WRITE_IDS), page (1-based) and text (1 to 1000 printable ASCII characters and newlines, at most 30 paragraphs) are required. The text is placed in the tablet's text frame (x -468, width 936) at y 234 or lower, never over existing ink, or in region {x, y, width, height} in page units (x centred on 0, y down from the top). Placement on devices is unproven: the tablet may draw the text at its own position, and an appended text block on a tablet-written page has not been tried on a device. Callers should pass expectedPageHash, the rmHash from backup_document. Every call backs up first, retries up to 3 attempts on a root or page change, verifies the page after the commit and restores the document on failure. Returns hashes, chars, paragraphs, lines, pos {x, y, width}, bbox, nonWhiteBefore and nonWhiteAfter, backupId, attempts, verified, restored, restoreVerified (null when no restore ran) and authorSource.",
      inputSchema: z.object({
        id,
        page: z.number().int().min(1).max(10000),
        text: z.string().min(1).max(1000),
        expectedPageHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
        region: z.object({ x: num, y: num, width: num.positive(), height: num.positive() }).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    (input) => run(() => writePageText(input)),
  );

  server.registerTool(
    "add_image_page",
    {
      description:
        "Append a PNG image as a new last page of a notebook, drawn as fine black fineliner strokes (dark pixels, one stroke per run per row, scaled to fit the page and centred). Never edits existing pages or their order. id (listed in REMARKCP_STROKE_WRITE_IDS) and png (base64, at most 3 MB decoded, at most 4096 px on a side, at most 80000 strokes after conversion) are required. Callers should pass expectedPageCount (the pages count from backup_document): a different current count aborts, and a retried call cannot add twice. Every call backs up first (the document line, index, .content, .metadata and .pagedata), retries up to 3 attempts on a root change, verifies the append after the commit and restores the document on failure. Unproven on devices. Returns backupId, pageId, page, pageCountBefore, pageCountAfter, strokes, imageWidth, imageHeight, newPageHash, oldRootHash, newRootHash, generation, nonWhiteAfter, verified, reason, restored and restoreVerified (null when no restore ran).",
      inputSchema: z.object({
        id,
        png: z.string().min(1).max(MAX_PNG_BASE64),
        expectedPageCount: z.number().int().min(0).max(100000).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    (input) => run(() => addImagePage(input)),
  );

  server.registerTool(
    "restore_document",
    {
      description:
        "Put one notebook's backed-up line back into the current root, keeping every other document. Any change to that notebook since the backup is discarded, including new ink synced from the tablet. backupId is required. Returns {backupId, docId, restored, verified, rootHash, generation}; verified false means the swap was made but the read-back did not show it.",
      inputSchema: z.object({ backupId: z.string().max(100) }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    ({ backupId }) => run(() => restoreDocument(backupId)),
  );
}
