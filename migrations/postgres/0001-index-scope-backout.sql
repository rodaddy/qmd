-- Backout for 0001-index-scope.sql. Works after phase A alone or after phase B.
--
--   psql -v ON_ERROR_STOP=1 -f 0001-index-scope-backout.sql
--
-- After phase A alone: runs online; step 1 is a no-op and step 2 drops the new
-- indexes and columns. The old binary never noticed them.
-- Re-runnable after an interruption at any statement: step 1 is one
-- transaction and step 2 is IF EXISTS throughout.
--
-- After phase B: stop writers and reinstall the old binary first. Step 1
-- restores UNIQUE (collection, path), PRIMARY KEY (name) and PRIMARY KEY (key)
-- in one transaction, and refuses while a second index has rows that would
-- collide under the old keys.
--
-- After another index (e.g. Bilby) has written: remove its rows first, then
-- run this file, e.g.
--   DELETE FROM documents         WHERE index_name LIKE 'bilby-%';
--   DELETE FROM store_collections WHERE index_name LIKE 'bilby-%';
--   DELETE FROM store_config      WHERE index_name LIKE 'bilby-%';
--
-- Last resort: the pg_dump restore point taken before phase B.

\set ON_ERROR_STOP on

-- Step 1: restore the old keys, only while phase B's key layout is in place
-- (the constraint documents_index_collection_path_key exists). Detected by key
-- layout, not nullability, so a re-run after step 1 committed skips to step 2.
BEGIN;
SET LOCAL lock_timeout = '10s';
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'documents'::regclass
       AND conname = 'documents_index_collection_path_key'
  ) THEN
    RETURN;  -- phase B never ran, or step 1 already did
  END IF;

  IF EXISTS (SELECT 1 FROM documents GROUP BY collection, path HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'backout refused: documents has (collection, path) rows in more than one index; delete the other index''s rows first';
  END IF;
  IF EXISTS (SELECT 1 FROM store_collections GROUP BY name HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'backout refused: store_collections has a name in more than one index; delete the other index''s rows first';
  END IF;

  -- config_hash is per index after phase B; the old binary re-syncs without it.
  DELETE FROM store_config WHERE key = 'config_hash';
  IF EXISTS (SELECT 1 FROM store_config GROUP BY key HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'backout refused: store_config has a key in more than one index; delete the other index''s rows first';
  END IF;

  ALTER TABLE documents ADD CONSTRAINT documents_collection_path_key UNIQUE (collection, path);
  ALTER TABLE documents DROP CONSTRAINT documents_index_collection_path_key;
  CREATE INDEX IF NOT EXISTS idx_documents_collection ON documents (collection, active);
  ALTER TABLE store_collections DROP CONSTRAINT store_collections_pkey,
                                ADD PRIMARY KEY (name);
  ALTER TABLE store_config DROP CONSTRAINT store_config_pkey,
                           ADD PRIMARY KEY (key);
END
$$;
COMMIT;

-- Step 2: drop the new indexes and columns. Online, idempotent.
SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS documents_index_collection_path_key;
DROP INDEX CONCURRENTLY IF EXISTS idx_documents_index_collection;
ALTER TABLE documents         DROP COLUMN IF EXISTS index_name;
ALTER TABLE store_collections DROP COLUMN IF EXISTS index_name;
ALTER TABLE store_config      DROP COLUMN IF EXISTS index_name;
