import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { z } from "zod";
import { version } from "../../package.json";
import { authenticate } from "../../lib/auth";
import { getSql, schemaReady } from "../../lib/page-index";
import { searchPages } from "../../lib/page-index/search";
import {
  checkConnection,
  listFolder,
  readDocument,
  renderPage,
  searchDocuments,
} from "../../lib/remarkable";
import { accessOf, audit, requireVisible, searchableIds, visibleDocs } from "./guard";
import { toolError, toolResult } from "./results";
import { appendIds, strokeWriteIds } from "../../lib/remarkable/backup";
import { registerAppendTool } from "./append-tool";
import { registerStrokeTools } from "./stroke-tools";
import { registerWriteTools, writesEnabled } from "./write-tools";

// OCR of up to 20 image-only PDF pages can outlast the platform default.
export const maxDuration = 300;

const mcp = createMcpHandler(
  (server) => {
    audit(server);
    server.registerTool(
      "status",
      {
        description:
          "Server name, version, read-only and writesEnabled flags, whether a reMarkable token is configured, whether the cloud accepted a token exchange, and whether page search is available (DATABASE_URL is set and the schema is applied). Connection errors are a short class only.",
      },
      async (ctx) => {
        const { label, scope, configError } = accessOf(ctx);
        // A scoped token learns nothing about the deployment: no cloud, token or database state.
        if (scope) {
          const canWrite = scope.allowWrites && writesEnabled();
          const canAppend = scope.allowAppend && appendIds().includes(scope.notebooks[0]);
          return toolResult({
            name: "remarkcp",
            version,
            readOnly: !canWrite && !canAppend,
            tokenLabel: label,
            scope: { notebooks: scope.notebooks, folders: scope.folders },
            ...(scope.allowAppend && { canAppend }),
          });
        }
        const remarkable = await checkConnection();
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                name: "remarkcp",
                version,
                readOnly: !writesEnabled(),
                writesEnabled: writesEnabled(),
                remarkableTokenConfigured: Boolean(process.env.REMARKABLE_TOKEN),
                remarkableConnected: remarkable.connected,
                remarkableError: remarkable.error,
                pageSearchAvailable: await pageSearchReady(),
                ...(appendIds().length > 0 && { appendEnabled: true }),
                ...(configError && { scopedTokensConfig: configError }),
              }),
            },
          ],
        };
      },
    );

    server.registerTool(
      "list_documents",
      {
        description:
          "List a folder's direct children. folder is a path like /Work/Meetings or a folder id; default is the root. Trash is omitted unless includeTrash is true.",
        inputSchema: z.object({
          folder: z.string().max(500).optional(),
          includeTrash: z.boolean().optional(),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ folder, includeTrash }, ctx) => {
        try {
          return toolResult(
            listFolder(await visibleDocs(accessOf(ctx)), folder, includeTrash ?? false),
          );
        } catch (err) {
          return toolError(err);
        }
      },
    );

    server.registerTool(
      "search_documents",
      {
        description:
          "Case-insensitive substring search on document and folder names. query is required. Optional type (folder or document) and limit (default 25, max 100). Does not search content.",
        inputSchema: z.object({
          query: z.string().min(1).max(500),
          type: z.enum(["folder", "document"]).optional(),
          limit: z.number().int().min(1).max(100).optional(),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ query, type, limit }, ctx) => {
        try {
          return toolResult(
            searchDocuments(await visibleDocs(accessOf(ctx)), query, { type, limit }),
          );
        } catch (err) {
          return toolError(err);
        }
      },
    );

    server.registerTool(
      "read_document",
      {
        description:
          "Read a document by id. Optional pages (a range like 1-3, max 20 per call). A cut range sets truncated and nextPage. Returns page count plus per-page text and highlights. Notebooks use typed text from .rm pages plus handwriting OCR already stored by the page index for the same page version (source: ocr; read only, empty until /api/index has indexed the page; if the lookup fails, message says some pages could not be OCRed). PDFs add extracted text; PDF pages with no text layer are OCRed (source: ocr, stored in the page index, needs the page index database) from the rendered page including the PDF background. EPUB text extraction is unsupported; highlights still return.",
        inputSchema: z.object({
          id: z.string().min(1).max(80),
          pages: z
            .string()
            .regex(/^[1-9]\d{0,5}(-[1-9]\d{0,5})?$/)
            .optional(),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ id, pages }, ctx) => {
        try {
          await requireVisible(accessOf(ctx), id);
          return toolResult(await readDocument(id, pages));
        } catch (err) {
          return toolError(err);
        }
      },
    );

    server.registerTool(
      "render_page",
      {
        description:
          "Render one page as PNG. id and page (1-based) are required. Notebooks draw ink. PDF pages show the PDF page with annotation strokes on top; EPUB pages show strokes on white without the book text.",
        inputSchema: z.object({
          id: z.string().min(1).max(80),
          page: z.number().int().min(1),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ id, page }, ctx) => {
        try {
          await requireVisible(accessOf(ctx), id);
          const result = await renderPage(id, page);
          return {
            content: [
              { type: "text" as const, text: result.text },
              {
                type: "image" as const,
                data: Buffer.from(result.png).toString("base64"),
                mimeType: "image/png",
              },
            ],
          };
        } catch (err) {
          return toolError(err);
        }
      },
    );

    if (process.env.DATABASE_URL) {
      server.registerTool(
        "search_pages",
        {
          description:
            "Search handwriting and typed text in notebook pages and OCRed PDF pages. query is required. Optional limit (default 10, max 20). Returns per hit: notebook id, page id, provenance (native, ocr, vision_summary), and a text snippet (max 300 chars). Does not return restricted content.",
          inputSchema: z.object({
            query: z.string().min(1).max(500),
            limit: z.number().int().min(1).max(20).optional(),
          }),
          annotations: { readOnlyHint: true },
        },
        async ({ query, limit }, ctx) => {
          try {
            const ids = await searchableIds(accessOf(ctx));
            if (ids?.length === 0) return toolResult([]);
            const hits = await searchPages(query, limit ?? 10, ids);
            return toolResult(hits);
          } catch (err) {
            return toolError(err);
          }
        },
      );
    }
    if (writesEnabled()) {
      registerWriteTools(server);
      if (strokeWriteIds().length) registerStrokeTools(server);
    }
    // Independent of writes and of the stroke list.
    if (appendIds().length) registerAppendTool(server);
  },
  { serverInfo: { name: "remarkcp", version } },
);

// Any database error reads as unavailable, like search_pages itself.
async function pageSearchReady(): Promise<boolean> {
  try {
    const sql = getSql();
    return sql ? await schemaReady(sql) : false;
  } catch {
    return false;
  }
}

// authenticate() decides who the caller is (401/503 included); withMcpAuth carries
// that to the tool callbacks as ctx.http.authInfo.extra.access. The token itself is not kept.
async function handle(request: Request): Promise<Response> {
  const access = authenticate(request);
  if (access instanceof Response) return access;
  const authInfo = { token: "", clientId: access.label, scopes: [], extra: { access } };
  return withMcpAuth(mcp, () => authInfo, { required: true })(request);
}

export { handle as DELETE, handle as GET, handle as POST };
