import type { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import { openLibrary } from "../../lib/remarkable/library";
import { appendPdfPage } from "../../lib/remarkable/append";
import { MAX_PNG_BASE64 } from "../../lib/rm/image";
import { accessOf, requireAppend } from "./guard";
import { toolError, toolResult } from "./results";

type Server = Parameters<Parameters<typeof createMcpHandler>[0]>[0];

export function registerAppendTool(server: Server): void {
  server.registerTool(
    "append_pdf_page",
    {
      description:
        "Add one page at the end of a PDF document; every older page, its ink and its page id stay as they are. id (a PDF document listed in REMARKCP_APPEND_IDS; a notebook or EPUB is refused), exactly one of pdf (base64, exactly one page) or png (base64, at most 4096 px on a side; becomes a page filling its pixel size in points, long side at most 842), each at most 3 MB decoded, and expectedPageCount (the document's current page count, from read_document; a different count aborts with no retry and the error gives the real count) are required. The whole PDF after the append may not pass 20 MB. Backs up first (needs BLOB_STORE_ID), retries up to 3 attempts on a root change, verifies after the commit and restores the document on failure. Returns {id, pageCountBefore, pageCountAfter, pageId, pdfBytes, backupId, attempts, verified, reason, restored, restoreVerified}.",
      inputSchema: z.object({
        id: z.string().min(1).max(80),
        pdf: z.string().min(1).max(MAX_PNG_BASE64).optional(),
        png: z.string().min(1).max(MAX_PNG_BASE64).optional(),
        expectedPageCount: z.number().int().min(0).max(100000),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input, ctx) => {
      try {
        await requireAppend(accessOf(ctx), input.id, openLibrary());
        return toolResult(await appendPdfPage(input));
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
