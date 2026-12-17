import type { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import {
  MAX_UPLOAD_BYTES,
  createFolder,
  moveDocument,
  uploadDocument,
} from "../../lib/remarkable/write";
import { accessOf, requireMaster } from "./guard";
import { toolError, toolResult } from "./results";

type Server = Parameters<Parameters<typeof createMcpHandler>[0]>[0];

export function writesEnabled(): boolean {
  return process.env.REMARKCP_ENABLE_WRITES === "true";
}

const name = z.string().trim().min(1).max(200);
const id = z.string().min(1).max(80);
// base64 of 20 MB plus whitespace slack; the decoded size is checked exactly later
const content = z.string().max(Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 1024 * 1024);

const annotations = { readOnlyHint: false, destructiveHint: false } as const;

async function run<T>(fn: () => Promise<T>) {
  try {
    return toolResult(await fn());
  } catch (err) {
    return toolError(err);
  }
}

export function registerWriteTools(server: Server): void {
  server.registerTool(
    "create_folder",
    {
      description:
        "Create a folder. name is required. parent is a folder id outside trash; omit it for the root. Returns {id}.",
      inputSchema: z.object({ name, parent: id.optional() }),
      annotations,
    },
    ({ name, parent }, ctx) =>
      run(async () => {
        requireMaster(accessOf(ctx), "create_folder");
        return createFolder(name, parent);
      }),
  );

  server.registerTool(
    "upload_document",
    {
      description:
        "Upload a new document. title is required. parent is a folder id outside trash; omit it for the root. format is markdown, html, pdf or epub. markdown and html content is plain text rendered to a PDF. pdf and epub content is base64, max 20 MB decoded. Returns {id}. Never overwrites.",
      inputSchema: z.object({
        title: name,
        parent: id.optional(),
        content,
        format: z.enum(["markdown", "html", "pdf", "epub"]),
      }),
      annotations,
    },
    (input, ctx) =>
      run(async () => {
        requireMaster(accessOf(ctx), "upload_document");
        return uploadDocument(input);
      }),
  );

  server.registerTool(
    "move_document",
    {
      description:
        "Move and/or rename a document or folder. id is required. parent is the new folder id, or an empty string for the root. newName renames. parent cannot be trash or any folder inside trash. An item already in trash can be renamed, or restored by moving it to a folder outside trash. Only metadata changes. Returns {id}.",
      inputSchema: z.object({
        id,
        parent: z.string().max(80).optional(),
        newName: name.optional(),
      }),
      annotations,
    },
    (input, ctx) =>
      run(async () => {
        requireMaster(accessOf(ctx), "move_document");
        return moveDocument(input);
      }),
  );
}
