import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import YAML from "yaml";

// Run manually with:
//   QMD_ENABLE_POSTGRES_TESTS=1 \
//   QMD_TEST_POSTGRES_URL=postgresql://localhost/qmd_test \
//   bun test --preload ./src/test-preload.ts test/store.postgres.test.ts
const RUN_POSTGRES_TESTS = process.env.QMD_ENABLE_POSTGRES_TESTS === "1";

// Opt-in integration tests. Defaults assume local PostgreSQL socket/TCP access
// with the current OS user; override in CI or custom environments as needed.
const TEST_POSTGRES_URL =
  process.env.QMD_TEST_POSTGRES_URL ?? "postgresql://localhost/qmd_test";
const TEST_POSTGRES_DB = getDatabaseName(TEST_POSTGRES_URL);
const ADMIN_POSTGRES_URL =
  process.env.QMD_TEST_POSTGRES_ADMIN_URL ??
  replaceDatabase(TEST_POSTGRES_URL, "postgres");

let testConfigDir = "";

function getDatabaseName(connectionString: string): string {
  const url = new URL(connectionString);
  const databaseName = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
  if (!databaseName) {
    throw new Error(
      `Expected database name in QMD_TEST_POSTGRES_URL: ${connectionString}`,
    );
  }
  return databaseName;
}

function replaceDatabase(
  connectionString: string,
  databaseName: string,
): string {
  const url = new URL(connectionString);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

async function ensureTestDatabase(): Promise<void> {
  const admin = postgres(ADMIN_POSTGRES_URL, {
    max: 1,
    idle_timeout: 1,
    connect_timeout: 5,
  });

  try {
    await admin.unsafe(`CREATE DATABASE ${quoteIdentifier(TEST_POSTGRES_DB)}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (
      !message.includes("already exists") &&
      !message.includes("duplicate_database")
    ) {
      throw err;
    }
  } finally {
    await admin.end({ timeout: 5 });
  }

  const sql = postgres(TEST_POSTGRES_URL, {
    max: 1,
    idle_timeout: 1,
    connect_timeout: 5,
  });
  try {
    await sql.unsafe(`CREATE EXTENSION IF NOT EXISTS vector`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function resetDatabase(): Promise<void> {
  const sql = postgres(TEST_POSTGRES_URL, {
    max: 1,
    idle_timeout: 1,
    connect_timeout: 5,
  });

  try {
    await sql.unsafe(`DROP TABLE IF EXISTS vectors CASCADE`);
    await sql.unsafe(`DROP TABLE IF EXISTS content_vectors CASCADE`);
    await sql.unsafe(`DROP TABLE IF EXISTS llm_cache CASCADE`);
    await sql.unsafe(`DROP TABLE IF EXISTS documents CASCADE`);
    await sql.unsafe(`DROP TABLE IF EXISTS content CASCADE`);
    await sql.unsafe(`DROP TABLE IF EXISTS path_contexts CASCADE`);
    await sql.unsafe(`DROP TABLE IF EXISTS collections CASCADE`);
    await sql.unsafe(`DROP TABLE IF EXISTS store_collections CASCADE`);
    await sql.unsafe(`DROP TABLE IF EXISTS store_config CASCADE`);
    await sql.unsafe(`CREATE EXTENSION IF NOT EXISTS vector`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function setupConfigDir(): Promise<void> {
  testConfigDir = await mkdtemp(join(tmpdir(), "qmd-pg-config-"));
  process.env.QMD_CONFIG_DIR = testConfigDir;
  await writeFile(
    join(testConfigDir, "index.yml"),
    YAML.stringify({ collections: {} }),
    "utf-8",
  );
}

async function cleanupConfigDir(): Promise<void> {
  if (testConfigDir) {
    await rm(testConfigDir, { recursive: true, force: true });
  }
  delete process.env.QMD_CONFIG_DIR;
}

async function importStoreModule() {
  process.env.QMD_BACKEND = "postgres";
  process.env.QMD_POSTGRES_URL = TEST_POSTGRES_URL;
  return await import("../src/store.js");
}

describe.skipIf(!RUN_POSTGRES_TESTS)("Postgres backend integration", () => {
  beforeAll(async () => {
    await ensureTestDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await setupConfigDir();
  });

  afterEach(async () => {
    await cleanupConfigDir();
    delete process.env.QMD_BACKEND;
    delete process.env.QMD_POSTGRES_URL;
  });

  test("createStore initializes postgres schema and pgvector index", async () => {
    const { createStore } = await importStoreModule();
    const store = createStore();

    try {
      expect(store.backend).toBe("postgres");
      store.ensureVecTable(3);

      const table = store.db
        .prepare(`SELECT to_regclass(current_schema() || '.vectors') AS name`)
        .get() as {
        name: string | null;
      } | null;
      expect(table?.name).toBeTruthy();

      const indexes = store.db
        .prepare(
          `
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = current_schema() AND tablename = 'vectors'
      `,
        )
        .all() as { indexname: string }[];
      expect(
        indexes.some((idx) => idx.indexname === "idx_vectors_embedding_hnsw"),
      ).toBe(true);
    } finally {
      store.close();
    }
  });

  // T1: two indexes share one database. Fixture: index A and index B each hold
  // rtech-infra/README.md (A "alpha" [1,0,0], B "beta" [0,1,0]); A also keeps an
  // inactive tombstone. Each row acts from B (or a CLI read verb) and returns
  // what B sees; A's rows, content and vectors must come through untouched.
  test.each([
    [
      "sync of a config listing only memory",
      (s: Ctx) => {
        s.mod.syncConfigToDb(s.b.db, {
          collections: { memory: { path: "/m", pattern: "**/*.md" } },
        });
        return s.b.db
          .prepare(
            `SELECT name FROM store_collections WHERE index_name = 'idx_b'`,
          )
          .all();
      },
      [{ name: "memory" }],
    ],
    [
      "insertDocument of the same collection and path",
      (s: Ctx) => {
        s.b.insertContent("hash-b2", "gamma", NOW);
        s.b.insertDocument(
          "rtech-infra",
          "README.md",
          "R",
          "hash-b2",
          NOW,
          NOW,
        );
        return s.b.findActiveDocument("rtech-infra", "README.md")?.hash;
      },
      "hash-b2",
    ],
    [
      "deactivateDocument",
      (s: Ctx) => {
        s.mod.deactivateDocument(s.b.db, "rtech-infra", "README.md");
        return s.b.findActiveDocument("rtech-infra", "README.md");
      },
      null,
    ],
    [
      "removeCollection",
      (s: Ctx) => s.mod.removeCollection(s.b.db, "rtech-infra").deletedDocs,
      1,
    ],
    [
      "clearAllEmbeddings with no collection",
      (s: Ctx) => {
        // B shares hash-a-old with A's inactive tombstone: A keeps its vector.
        s.b.insertDocument(
          "rtech-infra",
          "shared.md",
          "S",
          "hash-a-old",
          NOW,
          NOW,
        );
        s.b.insertEmbedding(
          "hash-a-old",
          0,
          0,
          new Float32Array([0, 0, 1]),
          "test",
          NOW,
        );
        s.mod.clearAllEmbeddings(s.b.db);
        return s.b.db
          .prepare(
            `SELECT cv.hash, v.hash_seq FROM content_vectors cv
             LEFT JOIN vectors v ON v.hash_seq = cv.hash || '_' || cv.seq
             WHERE cv.hash IN ('hash-b', 'hash-a-old')`,
          )
          .all();
      },
      [{ hash: "hash-a-old", hash_seq: "hash-a-old_0" }],
    ],
    [
      "searchFTS narrowed to B",
      (s: Ctx) =>
        paths(
          s.b.searchFTS("alpha", 10, undefined, undefined, true, ["idx_b"]),
        ),
      [],
    ],
    [
      "searchVec narrowed to B",
      async (s: Ctx) =>
        paths(
          await s.b.searchVec(
            "q",
            s.mod.DEFAULT_EMBED_MODEL,
            5,
            undefined,
            undefined,
            [1, 0, 0],
            undefined,
            true,
            ["idx_b"],
          ),
        ),
      ["qmd://rtech-infra/README.md"],
    ],
    [
      "searchFTS by default reads every index",
      (s: Ctx) => paths(s.b.searchFTS("alpha")),
      [A_README],
    ],
    [
      "searchFTS over A and B",
      (s: Ctx) =>
        paths(
          s.b.searchFTS("alpha", 10, undefined, undefined, true, [
            "idx_a",
            "idx_b",
          ]),
        ),
      [A_README],
    ],
    [
      "searchVec ranks by distance across indexes",
      async (s: Ctx) =>
        paths(
          await s.b.searchVec(
            "q",
            s.mod.DEFAULT_EMBED_MODEL,
            5,
            undefined,
            undefined,
            [1, 0, 0],
          ),
        ),
      [A_README, "qmd://rtech-infra/README.md"],
    ],
    [
      "searchVec past 100 nearest vectors of inactive documents",
      async (s: Ctx) => {
        for (let i = 0; i < 120; i++) {
          s.b.insertContent(`hash-x${i}`, `junk ${i}`, NOW);
          s.b.insertDocument("junk", `x${i}.md`, "X", `hash-x${i}`, NOW, NOW);
          s.b.insertEmbedding(
            `hash-x${i}`,
            0,
            0,
            new Float32Array([0, 0.001 * i, 1]),
            "test",
            NOW,
          );
        }
        s.b.db
          .prepare(`UPDATE documents SET active = 0 WHERE collection = 'junk'`)
          .run();
        return paths(
          await s.b.searchVec(
            "q",
            s.mod.DEFAULT_EMBED_MODEL,
            5,
            undefined,
            undefined,
            [0, 0, 1],
          ),
        ).sort();
      },
      [A_README, "qmd://rtech-infra/README.md"].sort(),
    ],
    ["getStatus counts B only", (s: Ctx) => s.b.getStatus().totalDocuments, 1],
    ["deleteInactiveDocuments", (s: Ctx) => s.b.deleteInactiveDocuments(), 0],
    [
      "ensureVecTable with another dimension",
      (s: Ctx) => {
        try {
          s.b.ensureVecTable(4);
          return "no throw";
        } catch (err) {
          return String(err).includes("dimension mismatch");
        }
      },
      true,
    ],
    [
      "CLI get of an ?index= path whose config file is absent",
      (s: Ctx) => runCli(["get", A_README]).out.includes("alpha"),
      true,
    ],
    [
      "CLI read verb with a changed config file (no registry write)",
      async () => {
        await writeFile(
          join(testConfigDir, "idx_a.yml"),
          YAML.stringify({ collections: { other: { path: "/o" } } }),
          "utf-8",
        );
        return runCli(["--index", "idx_a", "search", "alpha"]).status;
      },
      0,
    ],
    [
      "CLI default search reaches a collection no registry row names",
      (s: Ctx) => {
        s.b.insertContent("hash-n", "legacy note body", NOW);
        s.b.insertDocument("notes", "n.md", "N", "hash-n", NOW, NOW);
        return runCli(["search", "legacy", "--json"]).out.includes(
          "qmd://notes/n.md",
        );
      },
      true,
    ],
    [
      "default scope drops a collection only in the index that excludes it",
      async (s: Ctx) => {
        // idx_c excludes `notes`, idx_b includes it: C's note stays out of FTS
        // and vector search; with C alone in scope nothing matches.
        const c = s.mod.createStore(undefined, "idx_c");
        try {
          const notes = (includeByDefault: boolean) => ({
            collections: {
              notes: { path: "/n", pattern: "**/*.md", includeByDefault },
            },
          });
          s.mod.syncConfigToDb(c.db, notes(false));
          s.mod.syncConfigToDb(s.b.db, notes(true));
          c.insertContent("hash-c", "gamma hidden", NOW);
          c.insertDocument("notes", "c.md", "C", "hash-c", NOW, NOW);
          c.insertEmbedding(
            "hash-c",
            0,
            0,
            new Float32Array([0, 0, 1]),
            "test",
            NOW,
          );
          s.b.insertContent("hash-bn", "gamma kept", NOW);
          s.b.insertDocument("notes", "b.md", "B", "hash-bn", NOW, NOW);
          const scope = s.mod.searchIndexCollectionNames(s.b.db)!;
          const onlyC = s.mod.searchIndexCollectionNames(s.b.db, ["idx_c"])!;
          return [
            paths(s.b.searchFTS("gamma", 10, scope)),
            paths(
              await s.b.searchVec(
                "q",
                s.mod.DEFAULT_EMBED_MODEL,
                10,
                scope,
                undefined,
                [0, 0, 1],
              ),
            ).sort(),
            s.b.searchFTS("gamma", 10, onlyC, undefined, true, ["idx_c"])
              .length,
          ];
        } finally {
          c.close();
        }
      },
      [
        ["qmd://notes/b.md"],
        [A_README, "qmd://rtech-infra/README.md"].sort(),
        0,
      ],
    ],
    [
      "CLI read verb on an index whose config file is absent",
      (s: Ctx) => runCli(["--index", "idx_a", "status"]).status,
      0,
    ],
  ] as [string, (s: Ctx) => unknown, unknown][])(
    "index B: %s leaves index A intact",
    async (_name, act, expected) => {
      const mod = await importStoreModule();
      const a = mod.createStore(undefined, "idx_a");
      const b = mod.createStore(undefined, "idx_b");
      try {
        mod.syncConfigToDb(a.db, {
          collections: { "rtech-infra": { path: "/r", pattern: "**/*.md" } },
        });
        a.ensureVecTable(3);
        a.insertContent("hash-a", "alpha body", NOW);
        a.insertDocument("rtech-infra", "README.md", "R", "hash-a", NOW, NOW);
        a.insertEmbedding(
          "hash-a",
          0,
          0,
          new Float32Array([1, 0, 0]),
          "test",
          NOW,
        );
        a.insertContent("hash-a-old", "retired page", NOW);
        a.insertDocument(
          "rtech-infra",
          "old.md",
          "Old",
          "hash-a-old",
          NOW,
          NOW,
        );
        mod.deactivateDocument(a.db, "rtech-infra", "old.md");
        b.insertContent("hash-b", "beta body", NOW);
        b.insertDocument("rtech-infra", "README.md", "R", "hash-b", NOW, NOW);
        b.insertEmbedding(
          "hash-b",
          0,
          0,
          new Float32Array([0, 1, 0]),
          "test",
          NOW,
        );

        const before = snapshotA(a.db);
        expect(await act({ mod, a, b })).toEqual(expected);
        expect(snapshotA(a.db)).toEqual(before);
      } finally {
        a.close();
        b.close();
      }
    },
  );
});

type StoreModule = Awaited<ReturnType<typeof importStoreModule>>;
type Ctx = {
  mod: StoreModule;
  a: ReturnType<StoreModule["createStore"]>;
  b: ReturnType<StoreModule["createStore"]>;
};

const NOW = "2026-12-01T00:00:00.000Z";
const A_README = "qmd://rtech-infra/README.md?index=idx_a";

function paths(results: { filepath: string }[]): string[] {
  return results.map((r) => r.filepath);
}

/** Everything index A owns, plus the shared rows its documents point at. */
function snapshotA(db: Ctx["a"]["db"]) {
  const q = (sql: string) => db.prepare(sql).all();
  return {
    documents: q(
      `SELECT path, hash, active FROM documents WHERE index_name = 'idx_a' ORDER BY path`,
    ),
    collections: q(
      `SELECT * FROM store_collections WHERE index_name = 'idx_a' ORDER BY name`,
    ),
    config: q(
      `SELECT key, value FROM store_config WHERE index_name = 'idx_a' ORDER BY key`,
    ),
    content: q(
      `SELECT hash FROM content WHERE hash IN ('hash-a', 'hash-a-old') ORDER BY hash`,
    ),
    contentVectors: q(
      `SELECT hash, seq FROM content_vectors WHERE hash = 'hash-a'`,
    ),
    vectors: q(`SELECT hash_seq FROM vectors WHERE hash_seq = 'hash-a_0'`),
  };
}

/** A read verb through the real CLI, as a host whose config dir has no idx_a.yml. */
function runCli(args: string[]): { status: number | null; out: string } {
  const out = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../src/cli/qmd.ts", import.meta.url)), ...args],
    {
      env: {
        ...process.env,
        QMD_BACKEND: "postgres",
        QMD_POSTGRES_URL: TEST_POSTGRES_URL,
        QMD_CONFIG_DIR: testConfigDir,
      },
      encoding: "utf-8",
      timeout: 60_000,
    },
  );
  return { status: out.status, out: `${out.stdout}${out.stderr}` };
}
