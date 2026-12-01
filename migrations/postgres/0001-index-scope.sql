-- 0001-index-scope: scope the shared Postgres store per qmd index.
--
-- Adds index_name to documents, store_collections and store_config and moves
-- their keys to (index_name, ...). content, content_vectors, vectors and
-- llm_cache stay shared, keyed by hash.
--
-- Run with psql, one session (the owner map is a session temp table, and
-- CREATE INDEX CONCURRENTLY cannot run inside a transaction block):
--
--   Cutover, with the librarian and every other qmd writer paused for the
--   whole run (rehearsed 2026-12-01 on a copy of live: A+B in 2.2 s):
--     psql -v ON_ERROR_STOP=1 -f 0001-index-scope.sql
--   Phase A is idempotent, but do not run it beside the old binary: every
--   open of qmd 2.6.3 runs CREATE INDEX IF NOT EXISTS, which deadlocks with
--   phase A's CREATE INDEX CONCURRENTLY (rehearsal finding F1).
--
-- Phase B needs writers stopped: the old binary's ON CONFLICT(collection, path)
-- fails once that constraint is gone, and the new binary fails closed until
-- documents.index_name exists.
--
-- Restore point before phase B:
--   pg_dump -t documents -t store_collections -t store_config
-- Backout: 0001-index-scope-backout.sql

-- Owner map: collection -> index (the store file name). Generated from
-- ~/.config/qmd/*.yml; regenerate at cutover. A collection no store file owns
-- goes to 'legacy' (decision D1), an index no store file names, so no sync,
-- update or cleanup ever touches it again.
DROP TABLE IF EXISTS pg_temp.owner;
CREATE TEMP TABLE owner (index_name text NOT NULL, collection text PRIMARY KEY);
INSERT INTO owner (index_name, collection) VALUES
  ('legacy', 'AI_ArmPros')
  ,('legacy', 'ArmPros_Stuff')
  ,('legacy', 'ArmPros_app')
  ,('development', 'Development')
  ,('legacy', 'HomeAssistant')
  ,('global_docs_instructions', '_DOCS')
  ,('global_docs_instructions', '_ob')
  ,('legacy', '_reports')
  ,('legacy', 'agent')
  ,('legacy', 'agent-room')
  ,('legacy', 'ai-agents')
  ,('legacy', 'ai-cookbook')
  ,('legacy', 'ai-marketing-panel')
  ,('legacy', 'ai-second-brain')
  ,('legacy', 'aiHustle')
  ,('legacy', 'audiobook-pipeline')
  ,('legacy', 'autoJob-Evie')
  ,('ref-software-factory', 'bulkbridge')
  ,('legacy', 'bulkbridge-ai')
  ,('global_docs_instructions', 'claude.agents')
  ,('global_docs_instructions', 'claude.commands')
  ,('global_docs_instructions', 'claude.docs')
  ,('global_docs_instructions', 'claudex.plans')
  ,('global_docs_instructions', 'claudex.profiles')
  ,('global_docs_instructions', 'claudex.workflows')
  ,('legacy', 'closed-brain')
  ,('legacy', 'cluster-expansion')
  ,('global_docs_instructions', 'codex.hooks')
  ,('legacy', 'county-records')
  ,('ref-rtech-consulting', 'crm')
  ,('legacy', 'design-workbench')
  ,('legacy', 'discord-bridge')
  ,('legacy', 'fabric')
  ,('legacy', 'fleet-board')
  ,('legacy', 'fleet-bus')
  ,('legacy', 'ggshield-integration')
  ,('ref-Development', 'harnessrouter')
  ,('legacy', 'homelab-hq')
  ,('legacy', 'homelab-media-automation')
  ,('legacy', 'jeraptha')
  ,('ref-software-factory', 'king')
  ,('ref-king-skippy', 'king-agents')
  ,('ref-king-skippy', 'king-capital')
  ,('ref-king-skippy', 'king-content')
  ,('ref-king-skippy', 'king-core')
  ,('ref-king-skippy', 'king-dashboard')
  ,('ref-king-skippy', 'king-dashboard-gh-import')
  ,('ref-king-skippy', 'king-factory-kanban')
  ,('ref-king-skippy', 'king-infra')
  ,('ref-king-skippy', 'king-ingest')
  ,('ref-king-skippy', 'king-market-data')
  ,('ref-king-skippy', 'king-ops')
  ,('ref-king-skippy', 'king-rec-dashboard')
  ,('ref-king-skippy', 'king-reconciliation')
  ,('ref-king-skippy', 'king-signals')
  ,('ref-king-skippy', 'king-skippy')
  ,('ref-king-skippy', 'king-status')
  ,('ref-king-skippy', 'king-strategies')
  ,('ref-king-skippy', 'king-template')
  ,('ref-king-skippy', 'king-trading')
  ,('legacy', 'linkedin-pipeline')
  ,('legacy', 'mcp2cli')
  ,('legacy', 'monkeyproof')
  ,('legacy', 'monkeyproof-a2a')
  ,('legacy', 'open-brain')
  ,('legacy', 'open-seo')
  ,('legacy', 'openwhispr')
  ,('legacy', 'pages-platform')
  ,('legacy', 'personal-context-export')
  ,('legacy', 'pi-tools')
  ,('legacy', 'proxmox-skill')
  ,('legacy', 'qmd')
  ,('legacy', 'quick-prompt')
  ,('ref-Development', 'repo')
  ,('ref-software-factory', 'rodaddy')
  ,('legacy', 'rodaddy-HomeAssistantRodaddy')
  ,('legacy', 'rodaddybench')
  ,('ref-software-factory', 'rtech')
  ,('legacy', 'rtech-agents')
  ,('legacy', 'rtech-audit')
  ,('legacy', 'rtech-consulting')
  ,('legacy', 'rtech-document-studio')
  ,('legacy', 'rtech-infra')
  ,('legacy', 'rtech-mcps')
  ,('legacy', 'rtech-portal')
  ,('legacy', 'rtech-standards')
  ,('legacy', 'rtech-whisper')
  ,('legacy', 'skippy-agentspace')
  ,('ref-king-skippy', 'skippy-notes')
  ,('legacy', 'software-factory')
  ,('legacy', 'ssh-guard')
  ,('legacy', 'taxStrategy')
  ,('legacy', 'temp')
  ,('legacy', 'unifi-cloudflare-ddns')
  ,('legacy', 'vaultwarden-secrets')
  ,('legacy', 'web-bb-landing')
  ,('ref-king-skippy', 'web-king-docs')
  ,('legacy', 'youtube-content')
;

-- PHASE A: online. The old binary ignores the new column; rows it inserts
-- meanwhile get NULL and phase B backfills them.
SET lock_timeout = '5s';  -- each ALTER takes a brief ACCESS EXCLUSIVE; retry on timeout
ALTER TABLE documents         ADD COLUMN IF NOT EXISTS index_name text;  -- no default: metadata only
ALTER TABLE store_collections ADD COLUMN IF NOT EXISTS index_name text;
ALTER TABLE store_config      ADD COLUMN IF NOT EXISTS index_name text;

UPDATE documents d
   SET index_name = COALESCE((SELECT o.index_name FROM owner o WHERE o.collection = d.collection), 'legacy')
 WHERE d.index_name IS NULL;

-- A failed CONCURRENTLY build leaves an INVALID index that IF NOT EXISTS would
-- skip, so a re-run drops an invalid one first and rebuilds it (writers are
-- paused for the whole cutover). Phase B still refuses unless both are valid.
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT n.nspname, c.relname FROM pg_index i
              JOIN pg_class c ON c.oid = i.indexrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE i.indrelid = 'documents'::regclass
              AND c.relname IN ('documents_index_collection_path_key', 'idx_documents_index_collection')
              AND NOT i.indisvalid LOOP
    EXECUTE format('DROP INDEX %I.%I', r.nspname, r.relname);
  END LOOP;
END $$;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS documents_index_collection_path_key
    ON documents (index_name, collection, path);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_index_collection
    ON documents (index_name, collection, active);

-- PHASE B: cutover, librarian writers stopped, one transaction.
BEGIN;
SET LOCAL lock_timeout = '10s';
DO $$ BEGIN
  IF (SELECT count(*) FROM pg_index
       WHERE indexrelid IN (to_regclass('documents_index_collection_path_key'),
                            to_regclass('idx_documents_index_collection'))
         AND indisvalid) <> 2 THEN
    RAISE EXCEPTION 'documents_index_collection_path_key or idx_documents_index_collection is missing or INVALID (a failed CONCURRENTLY build); DROP INDEX CONCURRENTLY it and re-run this file';
  END IF;
END $$;
-- Every row follows the FINAL owner map, not only the NULLs: a phase-A run
-- under an older map may have stamped a collection with the wrong index.
UPDATE documents d
   SET index_name = COALESCE((SELECT o.index_name FROM owner o WHERE o.collection = d.collection), 'legacy')
 WHERE d.index_name IS DISTINCT FROM
       COALESCE((SELECT o.index_name FROM owner o WHERE o.collection = d.collection), 'legacy');
ALTER TABLE documents ALTER COLUMN index_name SET NOT NULL;
ALTER TABLE documents DROP CONSTRAINT documents_collection_path_key;
ALTER TABLE documents ADD CONSTRAINT documents_index_collection_path_key
      UNIQUE USING INDEX documents_index_collection_path_key;
DROP INDEX idx_documents_collection;  -- superseded by idx_documents_index_collection

-- Registry rows take the same owner as their documents (rehearsal finding F2).
UPDATE store_collections s
   SET index_name = COALESCE((SELECT o.index_name FROM owner o WHERE o.collection = s.name), 'legacy')
 WHERE s.index_name IS DISTINCT FROM
       COALESCE((SELECT o.index_name FROM owner o WHERE o.collection = s.name), 'legacy');
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM documents d JOIN store_collections s
              ON s.name = d.collection AND s.index_name <> d.index_name) THEN
    RAISE EXCEPTION 'a collection''s registry row and its documents landed in different indexes; regenerate the owner map';
  END IF;
END $$;
ALTER TABLE store_collections ALTER COLUMN index_name SET NOT NULL;
ALTER TABLE store_collections DROP CONSTRAINT store_collections_pkey,
                              ADD PRIMARY KEY (index_name, name);

DELETE FROM store_config WHERE key = 'config_hash';  -- forces each index to re-sync its own rows
UPDATE store_config SET index_name = 'development' WHERE index_name IS NULL;
ALTER TABLE store_config ALTER COLUMN index_name SET NOT NULL;
ALTER TABLE store_config DROP CONSTRAINT store_config_pkey,
                         ADD PRIMARY KEY (index_name, key);
COMMIT;
