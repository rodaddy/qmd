-- qmd store per-row fingerprint (runbook 0001, Rollback A integrity gate). Read-only.
--
--   psql -X -qAt -v ON_ERROR_STOP=1 -f cutover-rowhash.sql | LC_ALL=C sort
--
-- One line per row: <table>|<primary key>|md5(row as jsonb minus index_name)
-- for documents (id), content (hash), content_vectors (hash/seq) and vectors
-- (hash_seq). Dropping index_name makes pre-migration and post-backout lines
-- comparable. Unsorted here; the caller sorts with LC_ALL=C.
SET default_transaction_read_only = on;
SELECT 'documents|' || d.id || '|' || md5((to_jsonb(d) - 'index_name')::text) FROM documents d
UNION ALL
SELECT 'content|' || c.hash || '|' || md5((to_jsonb(c) - 'index_name')::text) FROM content c
UNION ALL
SELECT 'content_vectors|' || cv.hash || '/' || cv.seq || '|' || md5((to_jsonb(cv) - 'index_name')::text) FROM content_vectors cv
UNION ALL
SELECT 'vectors|' || v.hash_seq || '|' || md5((to_jsonb(v) - 'index_name')::text) FROM vectors v;
