import { authorize } from "@/lib/auth";
import {
  type Sql,
  type VersionRef,
  type VersionState,
  getSql,
  hashRmBytes,
  loadVersions,
  putLayers,
  putVersion,
  restrictVersion,
  retryBlobDeletes,
  schemaReady,
  syncVisibility,
} from "@/lib/page-index";
import { embedText, ocrPage } from "@/lib/page-index/models";
import { preparePage, withOcr } from "@/lib/page-index/prepare";
import {
  type Document,
  type FileEntry,
  findRmFile,
  getFile,
  isTrashed,
  listLibrary,
  mapLimit,
  pageIdsFromContent,
} from "@/lib/remarkable";

export const maxDuration = 300;

// Stop starting new pages this long before maxDuration; one page (download,
// render, OCR, embeddings) must fit in it.
const DEADLINE_MARGIN_MS = 60_000;
const MODEL_TIMEOUT_MS = 45_000;
const CONTENT_CONCURRENCY = 8;
const LOCK_KEY = 0x72656d61; // "rema"

type Stats = {
  processed: number;
  skipped: number;
  restricted: number;
  failed: number;
  documentsRemaining: number;
  done: boolean;
};

type Outcome = "processed" | "skipped" | "restricted";

export async function POST(request: Request): Promise<Response> {
  const denied = authorize(request);
  if (denied) return denied;
  const deadline = Date.now() + maxDuration * 1000 - DEADLINE_MARGIN_MS;

  const sql = getSql();
  if (!sql) return Response.json({ error: "unconfigured" }, { status: 503 });
  if (!(await schemaReady(sql))) {
    return Response.json({ error: "schema_missing" }, { status: 503 });
  }
  const limit = await readLimit(request);

  // Session-level lock: lock and unlock must run on the same connection.
  const conn = await sql.reserve();
  try {
    const [{ locked }] = await conn<{ locked: boolean }[]>`
      SELECT pg_try_advisory_lock(${LOCK_KEY}) AS locked
    `;
    if (!locked) return Response.json({ error: "busy" }, { status: 409 });
    try {
      return Response.json(await indexPass(sql, limit, deadline));
    } finally {
      await conn`SELECT pg_advisory_unlock(${LOCK_KEY})`;
    }
  } finally {
    conn.release();
  }
}

async function readLimit(request: Request): Promise<number> {
  try {
    const body = (await request.json()) as { limit?: unknown };
    if (typeof body.limit === "number" && body.limit >= 1) {
      return Math.floor(body.limit);
    }
  } catch {
    // no body
  }
  return Infinity;
}

async function readContent(doc: Document): Promise<Record<string, unknown> | null> {
  const entry = doc.files.find((file) => file.id.endsWith(".content"));
  if (!entry) return null;
  try {
    const content: unknown = JSON.parse(new TextDecoder().decode(await getFile(entry)));
    return content && typeof content === "object" ? (content as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function indexPass(sql: Sql, limit: number, deadline: number): Promise<Stats> {
  const stats: Stats = {
    processed: 0,
    skipped: 0,
    restricted: 0,
    failed: 0,
    documentsRemaining: 0,
    done: false,
  };
  await retryBlobDeletes(sql);

  const library = await listLibrary();
  const byId = new Map(library.documents.map((doc) => [doc.id, doc]));
  const notebooks = library.documents.filter(
    (doc) => doc.fileType === "notebook" && !isTrashed(doc, byId),
  );
  const versions = await loadVersions(sql);
  const contents = await mapLimit(notebooks, CONTENT_CONCURRENCY, readContent);

  let clean = library.complete;
  let attempts = 0;
  const seen: string[] = [];

  for (let i = 0; i < notebooks.length; i++) {
    const doc = notebooks[i];
    const content = contents[i];
    if (!content) {
      clean = false;
      continue;
    }
    for (const { id: pageId } of pageIdsFromContent(content, doc.files)) {
      const rmFile = findRmFile(doc.files, pageId);
      if (!rmFile) continue;
      const assetId = `${doc.id}/${pageId}`;

      // Known versions cost no download, so they never count against the deadline.
      const known = versions.get(`${assetId}:${rmFile.hash}`);
      if (known?.restricted || known?.hasOcr) {
        stats[known.restricted ? "restricted" : "skipped"]++;
        seen.push(assetId);
        continue;
      }

      if (Date.now() >= deadline || attempts >= limit) {
        stats.documentsRemaining = notebooks.length - i;
        await syncVisibility(sql, seen, false);
        return stats;
      }
      attempts++;
      seen.push(assetId);
      try {
        stats[await indexPage(sql, versions, doc.id, assetId, rmFile, deadline)]++;
      } catch {
        stats.failed++;
        clean = false;
      }
    }
  }

  stats.done = true;
  await syncVisibility(sql, seen, clean);
  return stats;
}

async function indexPage(
  sql: Sql,
  versions: Map<string, VersionState>,
  notebookId: string,
  assetId: string,
  rmFile: FileEntry,
  deadline: number,
): Promise<Outcome> {
  const rmBytes = await getFile(rmFile);
  const ref: VersionRef = {
    assetId,
    notebookId,
    sha256: hashRmBytes(rmBytes),
    entryHash: rmFile.hash,
  };

  // Entry hash and bytes disagree but the bytes are known: record the entry
  // hash as an alias so the next pass skips the download.
  const known = versions.get(`${assetId}:${ref.sha256}`);
  if (known?.restricted) {
    await restrictVersion(sql, ref);
    return "restricted";
  }
  if (known?.hasOcr) {
    await putVersion(sql, ref, null);
    return "skipped";
  }

  const page = await preparePage(rmBytes);
  if (!page) {
    await restrictVersion(sql, ref);
    return "restricted";
  }

  const signal = AbortSignal.timeout(
    Math.max(1, Math.min(deadline - Date.now(), MODEL_TIMEOUT_MS)),
  );
  const layers = withOcr(page.layers, await ocrPage(page.pngBytes, signal));
  if (!layers) {
    await restrictVersion(sql, ref);
    return "restricted";
  }

  // Embeddings are computed before any transaction opens.
  const embedded = await Promise.all(
    layers.map(async (layer) => ({
      ...layer,
      embedding: layer.text.trim() ? await embedText(layer.text, signal) : null,
    })),
  );
  const versionId = await putVersion(sql, ref, page.pngBytes);
  await putLayers(sql, versionId, embedded);
  return "processed";
}
