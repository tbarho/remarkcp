import { getSql } from "./index";
import { embedText } from "./models";

export type PageHit = {
  notebookId: string;
  pageId: string;
  provenance: string;
  snippet: string;
};

const SNIPPET_MAX = 300;

// Latest version per asset only; hidden assets and restricted versions never match.
// With a query embedding, keyword and vector ranks merge by RRF (k=60).
export async function searchPages(query: string, limit: number): Promise<PageHit[]> {
  const sql = getSql();
  if (!sql) throw new Error("unconfigured");
  const embedding = await embedText(query);
  const vector = embedding ? JSON.stringify(embedding) : null;

  const rows = await sql<{ asset_id: string; text: string; provenance: string }[]>`
    WITH latest AS (
      SELECT DISTINCT ON (v.asset_id) v.id, v.asset_id, v.restricted
      FROM page_versions v
      ORDER BY v.asset_id, v.created_at DESC
    ),
    visible AS (
      SELECT c.id, c.tsvector, c.embedding
      FROM page_chunks c
      JOIN latest lv ON lv.id = c.version_id
      JOIN page_assets a ON a.id = lv.asset_id
      WHERE NOT a.hidden AND NOT lv.restricted
    ),
    keyword AS (
      SELECT id, ROW_NUMBER() OVER (
        ORDER BY ts_rank(tsvector, plainto_tsquery('english', ${query})) DESC
      ) AS rank
      FROM visible
      WHERE tsvector @@ plainto_tsquery('english', ${query})
    ),
    semantic AS (
      SELECT id, ROW_NUMBER() OVER (ORDER BY embedding <=> ${vector}::vector) AS rank
      FROM visible
      WHERE ${vector}::vector IS NOT NULL AND embedding IS NOT NULL
    )
    SELECT lv.asset_id, l.text, l.provenance
    FROM page_chunks c
    JOIN page_text_layers l ON l.id = c.layer_id
    JOIN latest lv ON lv.id = c.version_id
    LEFT JOIN keyword k ON k.id = c.id
    LEFT JOIN semantic s ON s.id = c.id
    WHERE k.rank IS NOT NULL OR s.rank IS NOT NULL
    ORDER BY COALESCE(1.0 / (60 + k.rank), 0) + COALESCE(1.0 / (60 + s.rank), 0) DESC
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
