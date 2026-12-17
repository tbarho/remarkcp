import { getSql } from "./index";
import { embedText } from "./models";

export type PageHit = {
  notebookId: string;
  pageId: string;
  provenance: string;
  snippet: string;
};

const SNIPPET_MAX = 300;
const QUERY_EMBED_TIMEOUT_MS = 5_000;
// Candidates per ranker before the RRF merge.
const CANDIDATES = 50;

// notebookIds limits the candidates before ranking and LIMIT (undefined: all).
// Current version per asset only; hidden assets and restricted versions never match.
// With a query embedding, keyword and vector ranks merge by RRF (k=60). One hit
// per page: its best-scoring chunk.
export async function searchPages(
  query: string,
  limit: number,
  notebookIds?: string[],
): Promise<PageHit[]> {
  const sql = getSql();
  if (!sql) throw new Error("unconfigured");
  const embedding = await embedText(query, AbortSignal.timeout(QUERY_EMBED_TIMEOUT_MS));
  const vector = embedding ? JSON.stringify(embedding) : null;

  const rows = await sql<{ asset_id: string; text: string; provenance: string }[]>`
    WITH visible AS (
      SELECT c.id, c.tsvector, c.embedding
      FROM page_chunks c
      JOIN page_assets a ON a.current_version_id = c.version_id
      JOIN page_versions v ON v.id = c.version_id
      WHERE NOT a.hidden AND NOT v.restricted
        AND (${notebookIds ?? null}::text[] IS NULL OR a.notebook_id = ANY(${notebookIds ?? null}::text[]))
    ),
    keyword AS (
      SELECT id, RANK() OVER (ORDER BY score DESC) AS rank
      FROM (
        SELECT id, ts_rank(tsvector, plainto_tsquery('english', ${query})) AS score
        FROM visible
        WHERE tsvector @@ plainto_tsquery('english', ${query})
        ORDER BY score DESC, id
        LIMIT ${CANDIDATES}
      ) k
    ),
    semantic AS (
      SELECT id, RANK() OVER (ORDER BY distance) AS rank
      FROM (
        SELECT id, embedding <=> ${vector}::vector AS distance
        FROM visible
        WHERE ${vector}::vector IS NOT NULL AND embedding IS NOT NULL
        ORDER BY distance, id
        LIMIT ${CANDIDATES}
      ) s
    ),
    scored AS (
      SELECT v.asset_id, l.text, l.provenance, c.id,
        COALESCE(1.0 / (60 + k.rank), 0) + COALESCE(1.0 / (60 + s.rank), 0) AS score
      FROM page_chunks c
      JOIN page_text_layers l ON l.id = c.layer_id
      JOIN page_versions v ON v.id = c.version_id
      LEFT JOIN keyword k ON k.id = c.id
      LEFT JOIN semantic s ON s.id = c.id
      WHERE k.rank IS NOT NULL OR s.rank IS NOT NULL
    ),
    best AS (
      SELECT DISTINCT ON (asset_id) asset_id, text, provenance, score
      FROM scored
      ORDER BY asset_id, score DESC, id
    )
    SELECT asset_id, text, provenance FROM best
    ORDER BY score DESC, asset_id
    LIMIT ${limit}
  `;

  return rows.map((row) => {
    const [notebookId, pageId] = row.asset_id.split("/");
    return {
      notebookId,
      pageId,
      provenance: row.provenance,
      snippet:
        row.text.length > SNIPPET_MAX
          ? `${row.text.slice(0, SNIPPET_MAX - 3)}...`
          : row.text,
    };
  });
}
