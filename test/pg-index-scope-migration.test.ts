import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

// Opt in like test/store.postgres.test.ts; needs psql on PATH (the migration
// runs CREATE INDEX CONCURRENTLY and a session temp table, as an operator runs it):
//   QMD_ENABLE_POSTGRES_TESTS=1 QMD_TEST_POSTGRES_URL=postgresql://localhost/qmd_test \
//   bun test --preload ./src/test-preload.ts test/pg-index-scope-migration.test.ts
// The suite creates and drops its own database, MIGRATION_DB, beside that one.
const RUN_POSTGRES_TESTS = process.env.QMD_ENABLE_POSTGRES_TESTS === "1";
const BASE_POSTGRES_URL =
  process.env.QMD_TEST_POSTGRES_URL ?? "postgresql://localhost/qmd_test";
// A name unique to this run: the suite drops only the database it created itself.
const MIGRATION_DB = `qmd_migration_test_${process.pid}_${Date.now()}`;
let createdDb = false;
const withDatabase = (name: string): string => {
  const url = new URL(BASE_POSTGRES_URL);
  url.pathname = `/${name}`;
  return url.toString();
};
const TEST_POSTGRES_URL = withDatabase(MIGRATION_DB);
const ADMIN_POSTGRES_URL =
  process.env.QMD_TEST_POSTGRES_ADMIN_URL ?? withDatabase("postgres");
const MIGRATION = fileURLToPath(
  new URL("../migrations/postgres/0001-index-scope.sql", import.meta.url),
);
const BACKOUT = fileURLToPath(
  new URL(
    "../migrations/postgres/0001-index-scope-backout.sql",
    import.meta.url,
  ),
);

// The Postgres schema qmd created before index scoping (store.ts at f63678f),
// for the tables the migration changes; the new binary creates the rest.
const PRE_SCOPE_SCHEMA = `
CREATE TABLE content (hash TEXT PRIMARY KEY, doc TEXT NOT NULL, created_at TEXT NOT NULL,
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', COALESCE(doc, ''))) STORED);
CREATE TABLE documents (
  id BIGSERIAL PRIMARY KEY, collection TEXT NOT NULL, path TEXT NOT NULL, title TEXT NOT NULL,
  hash TEXT NOT NULL, created_at TEXT NOT NULL, modified_at TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (hash) REFERENCES content(hash) ON DELETE CASCADE, UNIQUE(collection, path));
CREATE INDEX idx_documents_collection ON documents(collection, active);
CREATE INDEX idx_documents_hash ON documents(hash);
CREATE INDEX idx_documents_path ON documents(path, active);
CREATE TABLE store_collections (name TEXT PRIMARY KEY, path TEXT NOT NULL, pattern TEXT NOT NULL DEFAULT '**/*.md',
  ignore_patterns TEXT, include_by_default INTEGER DEFAULT 1, update_command TEXT, context TEXT);
CREATE TABLE store_config (key TEXT PRIMARY KEY, value TEXT);
CREATE INDEX idx_content_tsv_gin ON content USING GIN (tsv);
`;

// An owned collection, a ref collection and one no store file owns, with the
// index the migration's owner map gives each.
const SEED = [
  {
    index: "development",
    collection: "Development",
    path: "a.md",
    body: "alpha alpha alpha apple",
    vec: [1, 0, 0],
  },
  {
    index: "ref-Development",
    collection: "repo",
    path: "b.md",
    body: "alpha alpha banana",
    vec: [0.8, 0.6, 0],
  },
  {
    index: "legacy",
    collection: "brand-new-coll",
    path: "c.md",
    body: "alpha cherry banana",
    vec: [0, 0.6, 0.8],
  },
];
const QUERIES = [
  { fts: "alpha", vec: [1, 0, 0] },
  { fts: "banana", vec: [0, 1, 0] },
  { fts: "cherry", vec: [0, 0, 1] },
];

let configDir = "";

async function withSql<T>(
  fn: (sql: postgres.Sql) => Promise<T>,
  url: string = TEST_POSTGRES_URL,
): Promise<T> {
  const sql = postgres(url, {
    max: 1,
    idle_timeout: 1,
    connect_timeout: 5,
    onnotice: () => {},
  });
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function dropTables(): Promise<void> {
  await withSql((sql) =>
    sql.unsafe(`DROP TABLE IF EXISTS vectors, content_vectors, llm_cache, documents, content,
      store_collections, store_config CASCADE`),
  );
}

/** Run SQL through psql as an operator does: a file path, or text on stdin. */
function psql(file: string | null, input?: string) {
  return spawnSync(
    "psql",
    [
      TEST_POSTGRES_URL,
      "-v",
      "ON_ERROR_STOP=1",
      "-q",
      ...(file ? ["-f", file] : []),
    ],
    { encoding: "utf-8", input },
  );
}

/** The primary and unique keys of the tables the migration changes. */
async function keys(): Promise<string[]> {
  const rows = await withSql(
    (
      sql,
    ) => sql`SELECT conrelid::regclass::text AS tbl, pg_get_constraintdef(oid) AS def FROM pg_constraint
                 WHERE contype IN ('p', 'u') AND conrelid::regclass::text IN ('documents', 'store_collections', 'store_config')
                 ORDER BY 1, 2`,
  );
  return rows.map((r) => `${r.tbl} ${r.def}`);
}

async function seed(withIndexName: boolean): Promise<void> {
  await withSql(async (sql) => {
    for (const [i, d] of SEED.entries()) {
      await sql`INSERT INTO content (hash, doc, created_at) VALUES (${`h${i}`}, ${d.body}, 't')`;
      if (withIndexName) {
        await sql`INSERT INTO documents (index_name, collection, path, title, hash, created_at, modified_at)
                  VALUES (${d.index}, ${d.collection}, ${d.path}, ${d.path}, ${`h${i}`}, 't', 't')`;
      } else {
        await sql`INSERT INTO documents (collection, path, title, hash, created_at, modified_at)
                  VALUES (${d.collection}, ${d.path}, ${d.path}, ${`h${i}`}, 't', 't')`;
      }
    }
  });
}

/** Embed the seed, then the ordered filepaths each query returns, as the development index. */
async function searchAsDevelopment(): Promise<string[][]> {
  process.env.QMD_BACKEND = "postgres";
  process.env.QMD_POSTGRES_URL = TEST_POSTGRES_URL;
  const { createStore, DEFAULT_EMBED_MODEL } = await import("../src/store.js");
  const store = createStore(undefined, "development");
  try {
    store.ensureVecTable(3);
    SEED.forEach((d, i) =>
      store.insertEmbedding(
        `h${i}`,
        0,
        0,
        new Float32Array(d.vec),
        "test",
        "t",
      ),
    );
    const out: string[][] = [];
    for (const q of QUERIES) {
      out.push(store.searchFTS(q.fts, 10).map((r) => r.filepath));
      const vec = await store.searchVec(
        "q",
        DEFAULT_EMBED_MODEL,
        10,
        undefined,
        undefined,
        q.vec,
      );
      out.push(vec.map((r) => r.filepath));
    }
    return out;
  } finally {
    store.close();
  }
}

describe.skipIf(!RUN_POSTGRES_TESTS)("Postgres index-scope migration", () => {
  beforeAll(async () => {
    await withSql(async (sql) => {
      await sql.unsafe(`CREATE DATABASE ${MIGRATION_DB}`);
      createdDb = true;
    }, ADMIN_POSTGRES_URL);
    await withSql((sql) => sql.unsafe(`CREATE EXTENSION IF NOT EXISTS vector`));
  });

  afterAll(async () => {
    if (!createdDb) return;
    await withSql(
      (sql) =>
        sql.unsafe(`DROP DATABASE IF EXISTS ${MIGRATION_DB} WITH (FORCE)`),
      ADMIN_POSTGRES_URL,
    );
  });

  afterEach(async () => {
    await rm(configDir, { recursive: true, force: true });
    delete process.env.QMD_CONFIG_DIR;
    delete process.env.QMD_BACKEND;
    delete process.env.QMD_POSTGRES_URL;
  });

  test("a migrated pre-scope database maps every row, searches like a fresh one, and backs out", async () => {
    configDir = await mkdtemp(join(tmpdir(), "qmd-pg-migration-"));
    process.env.QMD_CONFIG_DIR = configDir;
    await writeFile(
      join(configDir, "development.yml"),
      "collections: {}\n",
      "utf-8",
    );

    // Expected: the same rows written by the new binary into a fresh database.
    await dropTables();
    process.env.QMD_BACKEND = "postgres";
    process.env.QMD_POSTGRES_URL = TEST_POSTGRES_URL;
    (await import("../src/store.js"))
      .createStore(undefined, "development")
      .close();
    await seed(true);
    const fresh = await searchAsDevelopment();
    expect(fresh.flat()).toContain("qmd://brand-new-coll/c.md?index=legacy");

    await dropTables();
    await withSql(async (sql) => {
      await sql.unsafe(PRE_SCOPE_SCHEMA);
      await sql`INSERT INTO store_collections (name, path) VALUES ('Development', '/dev')`;
      await sql`INSERT INTO store_config (key, value) VALUES ('config_hash', 'old'), ('global_context', 'g')`;
    });
    await seed(false);
    const migrate = psql(MIGRATION);
    expect(migrate.status, migrate.stderr).toBe(0);

    const migrated = await withSql(async (sql) => ({
      documents:
        await sql`SELECT index_name, collection FROM documents ORDER BY collection`,
      collections: await sql`SELECT index_name, name FROM store_collections`,
      config: await sql`SELECT index_name, key FROM store_config ORDER BY key`,
    }));
    // Both sides sorted in JS: Postgres's collation and JS codepoint order differ on case.
    const byColl = (x: unknown[], y: unknown[]) =>
      String(x[0]) < String(y[0]) ? -1 : 1;
    expect(
      migrated.documents.map((r) => [r.collection, r.index_name]).sort(byColl),
    ).toEqual(SEED.map((d) => [d.collection, d.index]).sort(byColl));
    expect([...migrated.collections]).toEqual([
      { index_name: "development", name: "Development" },
    ]);
    expect([...migrated.config]).toEqual([
      { index_name: "development", key: "global_context" },
    ]);
    expect(await keys()).toEqual([
      "documents PRIMARY KEY (id)",
      "documents UNIQUE (index_name, collection, path)",
      "store_collections PRIMARY KEY (index_name, name)",
      "store_config PRIMARY KEY (index_name, key)",
    ]);
    expect(await searchAsDevelopment()).toEqual(fresh);

    // Backout: refused while a second index holds a colliding row.
    await withSql(
      (
        sql,
      ) => sql`INSERT INTO documents (index_name, collection, path, title, hash, created_at, modified_at)
                   VALUES ('bilby-x', 'Development', 'a.md', 'a.md', 'h0', 't', 't')`,
    );
    const refused = psql(BACKOUT);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("backout refused");
    // With that row gone: an interrupted backout (step 1 committed, step 2
    // never ran) finishes on a re-run, and a third run is a no-op.
    await withSql(
      (sql) => sql`DELETE FROM documents WHERE index_name = 'bilby-x'`,
    );
    const backout = await readFile(BACKOUT, "utf-8");
    const step1 = psql(null, backout.slice(0, backout.indexOf("-- Step 2")));
    expect(step1.status, step1.stderr).toBe(0);
    for (let run = 0; run < 2; run++) {
      const r = psql(BACKOUT);
      expect(r.status, r.stderr).toBe(0);
    }
    expect(await keys()).toEqual([
      "documents PRIMARY KEY (id)",
      "documents UNIQUE (collection, path)",
      "store_collections PRIMARY KEY (name)",
      "store_config PRIMARY KEY (key)",
    ]);
    const restored = await withSql(async (sql) => ({
      documents:
        await sql`SELECT collection, path, hash FROM documents ORDER BY hash`,
      collections: await sql`SELECT name FROM store_collections`,
      config: await sql`SELECT key FROM store_config`,
      indexName:
        await sql`SELECT 1 FROM information_schema.columns WHERE column_name = 'index_name'`,
    }));
    expect([...restored.documents]).toEqual(
      SEED.map((d, i) => ({
        collection: d.collection,
        path: d.path,
        hash: `h${i}`,
      })),
    );
    expect([...restored.collections]).toEqual([{ name: "Development" }]);
    expect([...restored.config]).toEqual([{ key: "global_context" }]);
    expect(restored.indexName.length).toBe(0);
  });
});
