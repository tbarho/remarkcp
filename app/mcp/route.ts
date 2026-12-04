import { createHash, timingSafeEqual } from "node:crypto";
import { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import { version } from "../../package.json";
import {
  RemarkableError,
  checkConnection,
  listDocuments,
  listFolder,
  readDocument,
  renderPage,
  searchDocuments,
} from "../../lib/remarkable";

function toolError(err: unknown) {
  if (!(err instanceof RemarkableError)) {
    return {
      content: [{ type: "text" as const, text: JSON.stringify({ error: "unavailable" }) }],
      isError: true,
    };
  }
  const body =
    err.message === err.code
      ? { error: err.code }
      : { error: err.code, message: err.message };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(body) }],
    isError: true,
  };
}

function toolResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}

const mcp = createMcpHandler(
  (server) => {
    server.registerTool(
      "status",
      {
        description:
          "Server name, version, read-only flag, whether a reMarkable token is configured, whether the cloud accepted a token exchange, and whether page search is available (DATABASE_URL is set). Connection errors are a short class only.",
      },
      async () => {
        const remarkable = await checkConnection();
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                name: "remarkcp",
                version,
                readOnly: true,
                remarkableTokenConfigured: Boolean(process.env.REMARKABLE_TOKEN),
                remarkableConnected: remarkable.connected,
                remarkableError: remarkable.error,
                pageSearchAvailable: Boolean(process.env.DATABASE_URL),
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
      async ({ folder, includeTrash }) => {
        try {
          return toolResult(
            listFolder(await listDocuments(), folder, includeTrash ?? false),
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
      async ({ query, type, limit }) => {
        try {
          return toolResult(
            searchDocuments(await listDocuments(), query, { type, limit }),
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
          "Read a document by id. Optional pages (a range like 1-3, max 20 per call). A cut range sets truncated and nextPage. Returns page count plus per-page text and highlights. Notebooks use typed text from .rm pages. PDFs add extracted text. EPUB text extraction is unsupported; highlights still return.",
        inputSchema: z.object({
          id: z.string().min(1).max(80),
          pages: z
            .string()
            .regex(/^[1-9]\d{0,5}(-[1-9]\d{0,5})?$/)
            .optional(),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ id, pages }) => {
        try {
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
          "Render one page as PNG. id and page (1-based) are required. Notebooks draw ink. PDF and EPUB pages show annotation strokes on white; the PDF background is not included.",
        inputSchema: z.object({
          id: z.string().min(1).max(80),
          page: z.number().int().min(1),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ id, page }) => {
        try {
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
            "Search handwriting and typed text in notebook pages. query is required. Optional limit (default 10, max 20). Returns per hit: notebook id, page id, provenance (native, ocr, vision_summary), and a text snippet (max 300 chars). Does not return restricted content.",
          inputSchema: z.object({
            query: z.string().min(1).max(500),
            limit: z.number().int().min(1).max(20).optional(),
          }),
          annotations: { readOnlyHint: true },
        },
        async ({ query, limit }) => {
          try {
            const { createPostgresStore } = await import("@/lib/page-index");
            const { embedText } = await import("@/lib/page-index/models");
            const store = createPostgresStore();
            if (!store) {
              return {
                content: [{ type: "text" as const, text: JSON.stringify({ error: "unavailable" }) }],
                isError: true,
              };
            }

            let embedFn: ((text: string) => Promise<number[] | null>) | undefined;
            try {
              embedFn = embedText;
            } catch {
              // fall back to keyword search
            }

            const results = await store.searchText(query, limit ?? 10, embedFn);
            const hits = results.map((hit) => {
              const [notebookId, pageId] = hit.assetId.split("/");
              return {
                notebookId,
                pageId,
                provenance: hit.provenance,
                snippet: hit.text.length > 300 ? `${hit.text.slice(0, 297)}...` : hit.text,
              };
            });

            return toolResult(hits);
          } catch (err) {
            return toolError(err);
          }
        },
      );
    }
  },
  { serverInfo: { name: "remarkcp", version } },
);

function unauthorized(): Response {
  return new Response("Unauthorized", {
    status: 401,
    headers: { "WWW-Authenticate": "Bearer" },
  });
}

function tokensEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

function authorize(request: Request): Response | null {
  const secret = process.env.REMARKCP_AUTH_SECRET;
  if (!secret) {
    return new Response("Service Unavailable", { status: 503 });
  }

  const header = request.headers.get("authorization");
  if (!header) return unauthorized();

  const space = header.indexOf(" ");
  const scheme = space === -1 ? header : header.slice(0, space);
  const token = space === -1 ? "" : header.slice(space + 1);
  if (scheme.toLowerCase() !== "bearer" || !token || !tokensEqual(token, secret)) {
    return unauthorized();
  }

  return null;
}

async function handle(request: Request): Promise<Response> {
  return authorize(request) ?? mcp(request);
}

export { handle as DELETE, handle as GET, handle as POST };
