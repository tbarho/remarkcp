import type { createMcpHandler } from "mcp-handler";
import type { Access } from "../../lib/auth";
import { RemarkableError, isFolder, listDocuments, type Document } from "../../lib/remarkable";
import { openLibrary, type LoadDocument } from "../../lib/remarkable/library";
import { appendIds, strokeWriteIds } from "../../lib/remarkable/backup";
import { isInScope, scopedDocs } from "../../lib/scope";
import { toolError } from "./results";

export type Server = Parameters<Parameters<typeof createMcpHandler>[0]>[0];
type Ctx = { http?: { authInfo?: { extra?: Record<string, unknown> } } };

// authenticate() puts the caller in authInfo.extra; withMcpAuth hands it to every tool as ctx.http.authInfo.
export function accessOf(ctx: Ctx): Access {
  return ctx.http!.authInfo!.extra!.access as Access;
}

function forbidden(message: string): RemarkableError {
  return new RemarkableError("forbidden", 0, message);
}

export async function visibleDocs(access: Access): Promise<Document[]> {
  const docs = await listDocuments();
  return access.scope ? scopedDocs(docs, access.scope) : docs;
}

// Document ids a search may rank; undefined means the whole library.
export async function searchableIds(access: Access): Promise<string[] | undefined> {
  if (!access.scope) return undefined;
  return (await visibleDocs(access)).filter((doc) => !isFolder(doc)).map((doc) => doc.id);
}

// An out of scope id fails exactly like a missing one.
// Walks the id's parents from the root index; pass one library to share it between checks.
export async function requireVisible(access: Access, id: string, message?: string, load?: LoadDocument): Promise<void> {
  if (access.scope && !(await isInScope(load ?? openLibrary(), access.scope, id))) {
    throw new RemarkableError("not_found", 0, message);
  }
}

export function requireMaster(access: Access, tool: string): void {
  if (access.scope) throw forbidden(`this token is scoped; ${tool} needs the master token`);
}

// Same answer for any id, so it leaks nothing.
export function requireWrites(access: Access): void {
  if (access.scope && !access.scope.allowWrites) throw forbidden("this token is read only; its REMARKCP_SCOPED_TOKENS entry needs allowWrites: true");
}

// Scoped notebook write: allowWrites, then scope, then the same allowlist the master obeys.
export async function requireNotebookWrite(access: Access, id: string, message?: string, load?: LoadDocument): Promise<void> {
  requireWrites(access);
  if (!access.scope) return;
  await requireVisible(access, id, message, load);
  if (!strokeWriteIds().includes(id)) throw forbidden("document not enabled for stroke writes; its id must be in REMARKCP_STROKE_WRITE_IDS");
}

// Append is its own permission: a non empty append list, then scope, then the id in that list, then REMARKCP_APPEND_IDS, which master obeys too.
export async function requireAppend(access: Access, id: string, load?: LoadDocument): Promise<void> {
  if (access.scope) {
    if (!access.scope.allowAppend) throw forbidden("this token cannot append; its REMARKCP_SCOPED_TOKENS entry needs allowAppend: true");
    await requireVisible(access, id, undefined, load);
    // listed documents only: a folder id in notebooks must not widen it
    if (!access.scope.appendNotebooks.includes(id)) throw new RemarkableError("not_found", 0);
  }
  if (!appendIds().includes(id)) throw forbidden("document not enabled for append; its id must be in REMARKCP_APPEND_IDS");
}

// add_image_page creates a PDF: a scoped token must put it in a folder it can see.
export async function requireParentInScope(access: Access, parent?: string, load?: LoadDocument): Promise<void> {
  if (!access.scope) return;
  if (!parent) throw forbidden("add_image_page needs a parent folder id in scope for this token (a notebook only scope cannot use it)");
  await requireVisible(access, parent, undefined, load);
}

type Handler = (...args: unknown[]) => unknown;

function outcomeOf(result: { isError?: boolean; content: { text: string }[] }): string {
  if (!result.isError) return "ok";
  const code = (JSON.parse(result.content[0].text) as { error: string }).error;
  return code === "not_found" ? "not_found" : code === "forbidden" ? "denied" : "error";
}

function timed(tool: string, cb: Handler): Handler {
  return async (...args) => {
    const started = Date.now();
    let outcome = "error";
    try {
      const result = await cb(...args);
      outcome = outcomeOf(result as Parameters<typeof outcomeOf>[0]);
      return result;
    } finally {
      console.info(
        JSON.stringify({
          event: "mcp_tool",
          tokenLabel: accessOf(args[args.length - 1] as Ctx).label,
          tool,
          outcome,
          latencyMs: Date.now() - started,
        }),
      );
    }
  };
}

// Tools that check scope themselves. A scoped token is denied any other tool, so a new tool is closed until listed here.
const SCOPE_AWARE = new Set([
  "status",
  "list_documents",
  "search_documents",
  "search_pages",
  "read_document",
  "render_page",
  "create_folder",
  "upload_document",
  "move_document",
  "backup_document",
  "write_page_strokes",
  "write_page_text",
  "add_image_page",
  "restore_document",
  "append_pdf_page",
]);

function scopeChecked(tool: string, cb: Handler): Handler {
  if (SCOPE_AWARE.has(tool)) return cb;
  return (...args) =>
    accessOf(args[args.length - 1] as Ctx).scope
      ? toolError(forbidden(`${tool} is not available to scoped tokens`))
      : cb(...args);
}

// Wraps every tool registered on the server: scope default deny, then one JSON line per call, no ids, names or token values.
export function audit(server: Server): void {
  const register = server.registerTool.bind(server) as (name: string, config: unknown, cb: Handler) => unknown;
  server.registerTool = ((name: string, config: unknown, cb: Handler) =>
    register(name, config, timed(name, scopeChecked(name, cb)))) as typeof server.registerTool;
}
