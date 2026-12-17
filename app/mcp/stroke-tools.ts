import type { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import { openLibrary } from "../../lib/remarkable/library";
import { backupDocument, restoreDocument } from "../../lib/remarkable/backup";
import { addImagePage } from "../../lib/remarkable/page-add";
import { MAX_PNG_BASE64 } from "../../lib/rm/image";
import { writePageStrokes } from "../../lib/remarkable/stroke-write";
import { writePageText } from "../../lib/remarkable/text-write";
import { accessOf, requireNotebookWrite, requireParentInScope, requireWrites } from "./guard";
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
    ({ id }, ctx) =>
      run(async () => {
        await requireNotebookWrite(accessOf(ctx), id);
        return backupDocument(id);
      }),
  );

  server.registerTool(
    "write_page_strokes",
    {
      description:
        "Draw text as black fineliner strokes on the page's existing ink layer (default), in empty space or in region, never over existing ink. id (listed in REMARKCP_STROKE_WRITE_IDS), page (1-based) and text (at most 60 characters: letters, digits, space, . , ! ? ' \" - : ; ( ) /) are required. Optional layer: \"existing\" (default, appends line blocks to the page's last ink layer, refuses a page with no ink) or \"new\" (adds a reMarkCP layer; unproven on devices, avoid). Callers should pass expectedPageHash, the rmHash from backup_document: a different current page aborts, and a retried call cannot write twice. Optional region {x, y, width, height} in page units (x centred on 0, y down from the top). Every call backs up first, retries up to 3 attempts on a root or page change, verifies the page after the commit and restores the document on failure. Refused, before any backup, if the page would end with more than 5000 strokes. Returns hashes, stroke counts, nonWhiteBefore and nonWhiteAfter, backupId, attempts, verified, restored, restoreVerified (null when no restore ran), the layer used and the text's bbox.",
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
    (input, ctx) =>
      run(async () => {
        await requireNotebookWrite(accessOf(ctx), input.id);
        return writePageStrokes(input);
      }),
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
    (input, ctx) =>
      run(async () => {
        await requireNotebookWrite(accessOf(ctx), input.id);
        return writePageText(input);
      }),
  );

  server.registerTool(
    "add_image_page",
    {
      description:
        "Save a PNG image as its own new one page PDF document; it is NOT drawn into a notebook and no notebook is changed. id (a notebook listed in REMARKCP_STROKE_WRITE_IDS, kept for client compatibility: it is only checked, never read or written), png (base64, at most 3 MB decoded, at most 4096 px on a side) and expectedPageCount (any count, ignored since nothing is appended; kept so existing clients validate) are required. Optional title (default \"Image YYYY-MM-DD HH:mm\", UTC) and parent (a folder id outside trash; omit for the root, but a scoped token must give a folder id inside its scope), checked like upload_document. The PDF page is the image's pixel size in points, scaled down so the long side is at most 842, with the image filling the page. Goes through upload_document, so it always creates a new id and never overwrites. Returns {id, title, parent, imageWidth, imageHeight, pdfBytes}.",
      inputSchema: z.object({
        id,
        png: z.string().min(1).max(MAX_PNG_BASE64),
        expectedPageCount: z.number().int().min(0).max(100000),
        title: z.string().trim().min(1).max(200).optional(),
        parent: id.optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    (input, ctx) =>
      run(async () => {
        const access = accessOf(ctx);
        const load = openLibrary();
        await requireNotebookWrite(access, input.id, undefined, load);
        await requireParentInScope(access, input.parent, load);
        return addImagePage(input);
      }),
  );

  server.registerTool(
    "restore_document",
    {
      description:
        "Put one notebook's backed-up line back into the current root, keeping every other document. Any change to that notebook since the backup is discarded, including new ink synced from the tablet. backupId is required. Returns {backupId, docId, restored, verified, rootHash, generation}; verified false means the swap was made but the read-back did not show it.",
      inputSchema: z.object({ backupId: z.string().max(100) }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    ({ backupId }, ctx) =>
      run(async () => {
        const access = accessOf(ctx);
        requireWrites(access);
        // The notebook id comes from the manifest: an out of scope one reads as an unknown backupId.
        return restoreDocument(backupId, undefined, (docId) => requireNotebookWrite(access, docId, "backup not found"));
      }),
  );
}
