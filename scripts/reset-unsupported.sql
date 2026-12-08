-- Lets /api/index retry pages marked unsupported by a single permanent failure
-- (unparseable or oversize; failures = 1). Pages that failed 3 times
-- (failures >= 3) stay unsupported unless you enable the opt-in block at the end. Preview: run the SELECT alone first; the
-- command below runs the UPDATE and DELETEs right away:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f scripts/reset-unsupported.sql
-- A page whose bytes still fail to parse is marked unsupported again on the next pass.

SELECT id, asset_id, sha256, entry_hash, failures FROM page_versions
WHERE unsupported AND failures <= 1;

-- page_assets.current_version_id references page_versions; the next pass sets it again.
UPDATE page_assets SET current_version_id = NULL
WHERE current_version_id IN (SELECT id FROM page_versions WHERE unsupported AND failures <= 1);

-- Unsupported versions keep no text, but clear any so the version delete cannot fail.
DELETE FROM page_chunks
WHERE version_id IN (SELECT id FROM page_versions WHERE unsupported AND failures <= 1);
DELETE FROM page_text_layers
WHERE version_id IN (SELECT id FROM page_versions WHERE unsupported AND failures <= 1);

DELETE FROM page_versions WHERE unsupported AND failures <= 1;

-- Opt-in: also retry unsupported pages that failed 3 times and have no text (e.g. counted
-- during an outage). A page the model really rejects costs at most 3 more model calls.
-- Uncomment, preview the SELECT first, then run the file as above.
-- SELECT id, asset_id, sha256, entry_hash, failures FROM page_versions v
-- WHERE unsupported AND failures >= 3
--   AND NOT EXISTS (SELECT 1 FROM page_text_layers l WHERE l.version_id = v.id);
-- UPDATE page_assets SET current_version_id = NULL WHERE current_version_id IN
--   (SELECT v.id FROM page_versions v WHERE unsupported AND failures >= 3
--    AND NOT EXISTS (SELECT 1 FROM page_text_layers l WHERE l.version_id = v.id));
-- DELETE FROM page_chunks WHERE version_id IN
--   (SELECT v.id FROM page_versions v WHERE unsupported AND failures >= 3
--    AND NOT EXISTS (SELECT 1 FROM page_text_layers l WHERE l.version_id = v.id));
-- DELETE FROM page_versions v WHERE unsupported AND failures >= 3
--   AND NOT EXISTS (SELECT 1 FROM page_text_layers l WHERE l.version_id = v.id);
