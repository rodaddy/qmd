-- qmd store integrity snapshot (runbook 0001). Read-only, deterministic.
--
--   psql -X -qAt -v ON_ERROR_STOP=1 [-v scope=Development] -f cutover-snapshot.sql
--
-- One line per table, and per group, of the form
--   <name>|<group>|<count>|md5(string_agg(md5(<row>), ',' ORDER BY <full key>))
-- where <row> is the whole row as jsonb (every column: halfvec embeddings,
-- tsvector, registry and config values) minus index_name. Dropping index_name
-- makes the same file run on the old and the migrated schema, and makes every
-- line except the *.idx / config_hash ones independent of the migration.
-- md5 per row first keeps string_agg far below the 1 GB value limit.
--
-- Lines:
--   <table>|<count>|<md5>                  every table, whole
--   documents.coll|<collection>|<n>|<md5>  per collection
--   <table>.idx|<index_name>|<n>|<md5>     per index ((none) before migration);
--                                          store_config.idx leaves config_hash out
--   store_config.config_hash|<index_name>|<n>|<md5>
--   <table>.outside|<scope>|<n>|<md5>      content, content_vectors, vectors rows
--                                          referenced by a document outside
--                                          collection :scope (default Development)
\if :{?scope}
\else
\set scope Development
\endif
SET default_transaction_read_only = on;


WITH snap_doc AS (SELECT d.id, d.collection, d.hash, to_jsonb(d) ->> 'index_name' AS ix, md5((to_jsonb(d) - 'index_name')::text) AS h FROM documents d)
SELECT 'documents|' || count(*) || '|' || coalesce(md5(string_agg(h, ',' ORDER BY id)), '') FROM snap_doc;
WITH snap_doc AS (SELECT d.id, d.collection, d.hash, to_jsonb(d) ->> 'index_name' AS ix, md5((to_jsonb(d) - 'index_name')::text) AS h FROM documents d)
SELECT 'documents.coll|' || collection || '|' || count(*) || '|' || md5(string_agg(h, ',' ORDER BY id))
  FROM snap_doc GROUP BY collection ORDER BY collection COLLATE "C";
WITH snap_doc AS (SELECT d.id, d.collection, d.hash, to_jsonb(d) ->> 'index_name' AS ix, md5((to_jsonb(d) - 'index_name')::text) AS h FROM documents d)
SELECT 'documents.idx|' || coalesce(ix, '(none)') || '|' || count(*) || '|' || md5(string_agg(h, ',' ORDER BY id))
  FROM snap_doc GROUP BY ix ORDER BY ix COLLATE "C" NULLS FIRST;

SELECT 'content|' || count(*) || '|' || coalesce(md5(string_agg(md5(to_jsonb(c)::text), ',' ORDER BY c.hash COLLATE "C")), '')
  FROM content c;
SELECT 'content_vectors|' || count(*) || '|' || coalesce(md5(string_agg(md5(to_jsonb(cv)::text), ',' ORDER BY cv.hash COLLATE "C", cv.seq)), '')
  FROM content_vectors cv;
SELECT 'vectors|' || count(*) || '|' || coalesce(md5(string_agg(md5(to_jsonb(v)::text), ',' ORDER BY v.hash_seq COLLATE "C")), '')
  FROM vectors v;
SELECT 'llm_cache|' || count(*) || '|' || coalesce(md5(string_agg(md5(to_jsonb(l)::text), ',' ORDER BY l.hash COLLATE "C")), '')
  FROM llm_cache l;

WITH snap_outside AS (SELECT DISTINCT hash FROM documents WHERE collection <> :'scope')
SELECT 'content.outside|' || :'scope' || '|' || count(*) || '|' || coalesce(md5(string_agg(md5(to_jsonb(c)::text), ',' ORDER BY c.hash COLLATE "C")), '')
  FROM content c WHERE c.hash IN (SELECT hash FROM snap_outside);
WITH snap_outside AS (SELECT DISTINCT hash FROM documents WHERE collection <> :'scope')
SELECT 'content_vectors.outside|' || :'scope' || '|' || count(*) || '|' || coalesce(md5(string_agg(md5(to_jsonb(cv)::text), ',' ORDER BY cv.hash COLLATE "C", cv.seq)), '')
  FROM content_vectors cv WHERE cv.hash IN (SELECT hash FROM snap_outside);
WITH snap_outside AS (SELECT DISTINCT hash FROM documents WHERE collection <> :'scope')
SELECT 'vectors.outside|' || :'scope' || '|' || count(*) || '|' || coalesce(md5(string_agg(md5(to_jsonb(v)::text), ',' ORDER BY v.hash_seq COLLATE "C")), '')
  FROM vectors v JOIN content_vectors cv ON v.hash_seq = cv.hash || '_' || cv.seq
 WHERE cv.hash IN (SELECT hash FROM snap_outside);

WITH snap_sc AS (SELECT s.name, to_jsonb(s) ->> 'index_name' AS ix, md5((to_jsonb(s) - 'index_name')::text) AS h FROM store_collections s)
SELECT 'store_collections|' || count(*) || '|' || coalesce(md5(string_agg(h, ',' ORDER BY name COLLATE "C", h)), '') FROM snap_sc;
WITH snap_sc AS (SELECT s.name, to_jsonb(s) ->> 'index_name' AS ix, md5((to_jsonb(s) - 'index_name')::text) AS h FROM store_collections s)
SELECT 'store_collections.idx|' || coalesce(ix, '(none)') || '|' || count(*) || '|' || md5(string_agg(h, ',' ORDER BY name COLLATE "C"))
  FROM snap_sc GROUP BY ix ORDER BY ix COLLATE "C" NULLS FIRST;

WITH snap_cfg AS (SELECT s.key, to_jsonb(s) ->> 'index_name' AS ix, md5((to_jsonb(s) - 'index_name')::text) AS h FROM store_config s)
SELECT 'store_config|' || count(*) || '|' || coalesce(md5(string_agg(h, ',' ORDER BY key COLLATE "C", h)), '')
  FROM snap_cfg WHERE key <> 'config_hash';
WITH snap_cfg AS (SELECT s.key, to_jsonb(s) ->> 'index_name' AS ix, md5((to_jsonb(s) - 'index_name')::text) AS h FROM store_config s)
SELECT 'store_config.idx|' || coalesce(ix, '(none)') || '|' || count(*) || '|' || md5(string_agg(h, ',' ORDER BY key COLLATE "C"))
  FROM snap_cfg WHERE key <> 'config_hash' GROUP BY ix ORDER BY ix COLLATE "C" NULLS FIRST;
WITH snap_cfg AS (SELECT s.key, to_jsonb(s) ->> 'index_name' AS ix, md5((to_jsonb(s) - 'index_name')::text) AS h FROM store_config s)
SELECT 'store_config.config_hash|' || coalesce(ix, '(none)') || '|' || count(*) || '|' || md5(string_agg(h, ',' ORDER BY h))
  FROM snap_cfg WHERE key = 'config_hash' GROUP BY ix ORDER BY ix COLLATE "C" NULLS FIRST;
