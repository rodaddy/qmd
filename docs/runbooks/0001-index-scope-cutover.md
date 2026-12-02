# Runbook 0001: index-scope cutover of the shared qmd Postgres store

State: WRITTEN. Rehearsed on local copies of live (R2a, R2b and the
fix-cutover lane, 2026-12-01). Never run against live.

Target: CNPG `general`, database `qmd`, `10.71.20.167:5432`, role `qmd`
(owner of every qmd table). Operator: the Mini (`rtech-mini-m4-core01`)
session that owns `~/node_modules/@tobilu/qmd`.

What changes: `migrations/postgres/0001-index-scope.sql` adds `index_name` to
`documents`, `store_collections` and `store_config` and re-keys them; the new
qmd build (this branch) requires it. No row is deleted except
`store_config.config_hash`. Measured on a copy (build C re-rehearsal, r3):
migration 1.75-2.34 s, backout 0.27 s, Rollback A 59.7 s with the smoke test (r4), Rollback B in
place 7.9 min at 4 GB `maintenance_work_mem` with 2 workers (5 min with 4
workers as postgres); live at 1 GB is not measured and will be slower.

## 0. Setup (one shell, used by every step)

```sh
export CUT=/Volumes/ThunderBolt/_tmp/_keep/qmd-cutover-$(date +%Y%m%d)
export PGB=/opt/homebrew/opt/postgresql@18/bin
export QMD_REPO="/Volumes/ThunderBolt/Development/qmd"  # REPLACE: rodaddy/qmd checkout at merged commit C
export QMD_C="0000000000000000000000000000000000000000"  # REPLACE: full sha of merged commit C (G1)
git -C "$QMD_REPO" rev-parse --verify HEAD >/dev/null && [ "$(git -C "$QMD_REPO" rev-parse HEAD)" = "$QMD_C" ] \
  && echo QMD_REPO_AT_C || echo "STOP: QMD_REPO is not a checkout at QMD_C"
mkdir -p "$CUT"
cp "$QMD_REPO/scripts/cutover-snapshot.sql" "$CUT/snapshot.sql"
cp "$QMD_REPO/scripts/cutover-rowhash.sql" "$CUT/rowhash.sql"
live() {  # read-write: migration, backout, restore only
  PGPASSWORD="$(security find-generic-password -s qmd-postgres -a qmd -w)" \
    "$@" -h 10.71.20.167 -p 5432 -U qmd -d qmd; }
liveRO() { PGOPTIONS='-c default_transaction_read_only=on' live "$@"; }
```

`_keep` is preserved by temp cleanup. The dump and the binary snapshot are the
rollback; never put them in a path that cleanup may empty.

Continue only on `QMD_REPO_AT_C`.

The integrity snapshot is `scripts/cutover-snapshot.sql` (copied to
`$CUT/snapshot.sql` above). Each line is
`<name>|<group>|<count>|md5(string_agg(md5(<row>), ',' ORDER BY <full key>))`
where `<row>` is the WHOLE row as jsonb minus `index_name`: every column,
including the `vectors.embedding` payloads, `content.doc` and `tsv`, and every
`store_collections` and `store_config` value. Lines: each table whole
(`documents|`, `content|`, `content_vectors|`, `vectors|`, `llm_cache|`,
`store_collections|`, `store_config|` without `config_hash`), `documents.coll|`
per collection, `<table>.idx|` per `index_name` (`(none)` before the
migration), `store_config.config_hash|` per index, and `<table>.outside|` for
the `content`, `content_vectors` and `vectors` rows referenced by a document
outside collection `Development` (`snap <file> -v scope=<collection>` changes it).
`snap` leaves no file when psql fails, and every gate that compares filtered
snapshots first runs `both`, so a failed snapshot can never print a GO token.
It hashes every vector: one run took 34-36 s on the copy, and the happy path
takes six (about 3.5 min).

```sh
snap() {  # $1: output file, then psql args; leaves no file when psql fails (17 statements)
  local o=$1; shift; rm -f "$o" "$o.part"
  liveRO $PGB/psql -X -qAt -v ON_ERROR_STOP=1 "$@" -f "$CUT/snapshot.sql" -o "$o.part" \
    && [ -s "$o.part" ] && mv "$o.part" "$o"; }
both() { [ -s "$1" ] && [ -s "$2" ] || { echo "NO GO: snapshot missing: $1 $2"; return 1; }; }
rows() {  # $1: output file; one sorted line per row, see below
  rm -f "$1" "$1.raw"
  liveRO $PGB/psql -X -qAt -v ON_ERROR_STOP=1 -f "$CUT/rowhash.sql" -o "$1.raw" \
    && LC_ALL=C sort "$1.raw" > "$1" && rm -f "$1.raw"; }
smoke_clean() {  # removes only what step 7 added; migrated schema only (before the backout)
  [ -e "$CUT/smoke-started" ] || { echo "smoke_clean: no smoke-started marker, nothing deleted"; return 0; }
  [ -s "$CUT/smoke-hashes.txt" ] || { echo "NO GO: smoke-started without smoke-hashes.txt; Rollback B"; return 1; }
  live $PGB/psql -X -v ON_ERROR_STOP=1 -v hs="$(paste -sd, "$CUT/smoke-hashes.txt")" -f - <<'SQL'
BEGIN;
CREATE TEMP TABLE smoke_h ON COMMIT DROP AS
  SELECT DISTINCT h AS hash FROM unnest(string_to_array(:'hs', ',')) AS h WHERE h <> '';
INSERT INTO smoke_h SELECT DISTINCT hash FROM documents  -- smoke_free proved none existed before step 7
  WHERE index_name = 'development' AND collection = 'cutover-smoke';
DELETE FROM documents WHERE index_name = 'development' AND collection = 'cutover-smoke';
DELETE FROM smoke_h s WHERE EXISTS (SELECT 1 FROM documents d WHERE d.hash = s.hash);
DELETE FROM vectors WHERE hash_seq IN (SELECT cv.hash || '_' || cv.seq FROM content_vectors cv JOIN smoke_h USING (hash));
DELETE FROM content_vectors WHERE hash IN (SELECT hash FROM smoke_h);
DELETE FROM content WHERE hash IN (SELECT hash FROM smoke_h);
DELETE FROM store_collections WHERE index_name = 'development' AND name = 'cutover-smoke';
COMMIT;
SQL
}
```

The row fingerprint is `scripts/cutover-rowhash.sql` (copied to
`$CUT/rowhash.sql`): one line per row, `<table>|<primary key>|md5(<row>)`, for
`documents` (`id`), `content` (`hash`), `content_vectors` (`hash/seq`) and
`vectors` (`hash_seq`), `<row>` again the whole row as jsonb minus
`index_name`. `rows` sorts it with `LC_ALL=C` and leaves no file when psql
fails. Measured on the copy: 1.32 M lines, 144 MB, about 23 s (it md5s
every embedding).
Rollback A compares the step 4 file with one taken after the backout.

## 1. Go/no-go gates

Every gate must pass. Any failure is NO-GO: stop, change nothing.

| # | Gate | Check | GO when |
|---|---|---|---|
| G1 | qmd fix merged | the qmd PR carrying this runbook is merged into `rodaddy/v2.6.3-repo-local`; `C` = that merge commit | `git -C $QMD_REPO rev-parse HEAD` = C |
| G2 | install pin bumped | Development PR "qmd-install: pin rodaddy/qmd C for the index-scope cutover" merged: `_ob/bin/qmd-install` `QMD_COMMIT=C`, `QMD_PINNED_VERSION="qmd 2.6.3 (<C7>)"`; Development root on `main`, pulled | `grep -n QMD_COMMIT= /Volumes/ThunderBolt/Development/_ob/bin/qmd-install` prints C |
| G3 | owner map current | regenerate it (section 1a) | output equals the VALUES block in `0001-index-scope.sql`; a difference needs a qmd PR first |
| G4 | tables owned by qmd | `liveRO $PGB/psql -XAtc "SELECT tablename||'='||tableowner FROM pg_tables WHERE schemaname='public' ORDER BY 1"` | every line ends `=qmd` |
| G5 | no other host will write | every other host that runs qmd against this database (Bilby CT109 and any `RTECH_QMD_WRITE_INDEXES` client) is stopped by its owner and stays stopped until it runs build C. qmd 2.6.3 does NOT refuse the migrated store: its `update` inserts content and then fails on `ON CONFLICT` (R2b F3), and even its reads sync the registry unscoped, deleting other indexes' `store_collections` rows while their `config_hash` stays, after which build C's `update` prints "No collections found" (rehearsal) | owners confirm in writing, and each owner's index name (the store file name its writer uses, e.g. `bilby-ct109`) is written one per line to `$CUT/other-writer-indexes.txt`. `index_name` does not exist before step 5, so step 5 records `SELECT DISTINCT index_name` right after the migration (`$CUT/migrated-indexes.txt`); Rollback A deletes only names on the G5 list that are not on the migrated list |
| G6 | tools | `$PGB/pg_dump --version` is 18.x; `/opt/homebrew/Cellar/pgvector/0.8.6` exists (restore drill); `df -h "$CUT"`: 3 GB free for `$CUT` plus 15 GB for the drill, which lives at `$CUT/drill` on the same volume, so `Avail` at least 18 GB | all true |
| G7 | embed backend | `curl -sf https://llama-swap.rodaddy.live/v1/models >/dev/null` | rc 0 |
| G8 | binary snapshot runs | step 2 below | `--version` rc 0 from the copy |

### 1a. Owner map regeneration (G3)

```sh
liveRO $PGB/psql -XAtc "SELECT DISTINCT collection FROM documents ORDER BY 1" > "$CUT/colls.txt"
uv run --script - "$CUT/colls.txt" > "$CUT/owner-values.sql" <<'PY'
# /// script
# dependencies = ["pyyaml"]
# ///
import glob, os, sys, yaml
owners = {}
for f in sorted(glob.glob(os.path.expanduser("~/.config/qmd/*.yml"))):
    for c in (yaml.safe_load(open(f)) or {}).get("collections") or {}:
        owners.setdefault(c, []).append(os.path.basename(f)[:-4])
colls = [l.strip() for l in open(sys.argv[1]) if l.strip()]
for c in sorted(colls):
    o = owners.get(c, [])
    if len(o) > 1: print(f"COLLISION {c}: {o}", file=sys.stderr)
print("\n  ,".join("  ('%s', '%s')" % ((o[0] if (o := owners.get(c)) else "legacy"), c) for c in sorted(colls)))
PY
sed -n '/^INSERT INTO owner/,/;$/p' "$QMD_REPO/migrations/postgres/0001-index-scope.sql" \
  | sed '1d;$d' | diff -w - "$CUT/owner-values.sql" && echo OWNER_MAP_SAME
```

A `COLLISION` line for a collection that has rows is NO-GO.

## 2. Binary snapshot (before anything rebuilds Development/qmd)

`~/node_modules/@tobilu/qmd` is a symlink farm into
`/Volumes/ThunderBolt/Development/qmd`, and node runs the realpath: the
installed qmd IS `Development/qmd/dist` plus its `node_modules`. Any
`npm run build` there swaps the installed binary, and a `cp -a` of the farm
preserves only links (R2b F4). Take a self-contained copy:

```sh
"$QMD_REPO/scripts/qmd-binary-snapshot.sh" "$CUT/qmd-old"
/opt/homebrew/opt/node@24/bin/node "$CUT/qmd-old/dist/cli/qmd.js" --version | tee "$CUT/qmd-old.version"
cat "$CUT/qmd-old/SNAPSHOT.txt"
EXP_VERSION="$(cat "$CUT/qmd-old.version")"
EXP_CLI="$(awk '/^sha256_cli:/ { print $2 }' "$CUT/qmd-old/SNAPSHOT.txt")"
EXP_STORE="$(awk '/^sha256_store:/ { print $2 }' "$CUT/qmd-old/SNAPSHOT.txt")"
qmd_resume_check() {  # $1: the host's qmd command, $2: the package dir it runs
  local v cli store refs
  v="$("$1" --version 2>&1)"
  cli="$(shasum -a 256 "$2/dist/cli/qmd.js" | cut -d' ' -f1)"
  store="$(shasum -a 256 "$2/dist/store.js" | cut -d' ' -f1)"
  refs="$(grep -c index_name "$2/dist/store.js")"
  echo "version=$v sha256_cli=$cli sha256_store=$store index_name_refs=$refs"
  [ "$v" = "$EXP_VERSION" ] && [ "$cli" = "$EXP_CLI" ] && [ "$store" = "$EXP_STORE" ] && [ "$refs" = 0 ] \
    && echo RESUME_OK || echo "HOLD: writer stays paused"
}
{ declare -p EXP_VERSION EXP_CLI EXP_STORE; declare -f qmd_resume_check; } > "$CUT/resume-check.sh"
```

GO: `--version` rc 0; `SNAPSHOT.txt` shows `index_name_refs_in_store_js: 0`
(the old build) and its `sha256_store`. The version line alone cannot tell old
from new (R2a F3); the hash can. `$CUT/resume-check.sh` holds the expected
version and hashes and `qmd_resume_check`, the binary check step 9 and
Rollback B run.

## 3. Pause every qmd writer

```sh
launchctl bootout gui/$(id -u)/com.rodaddy.exemplar-librarian   # the librarian (RunAtLoad)
launchctl bootout gui/$(id -u)/com.rico.qmd-sync                # daily 04:00 qmd-sync
pgrep -fl 'qmd\.js|/aqmd|qmd-sync'                              # must print nothing; wait for any run to finish
liveRO $PGB/psql -XAtc "SELECT pid||' '||usename||' '||coalesce(client_addr::text,'local')||' '||coalesce(application_name,'')||' '||state FROM pg_stat_activity WHERE datname='qmd' AND pid <> pg_backend_pid()"
```

GO: the last query prints nothing. A session there is a writer you have not
stopped: find its host and stop it there. Never terminate a session you have
not identified. Writers stay paused until step 8.

## 4. Snapshot, dump, restore drill

```sh
snap "$CUT/live-0.snap"
live $PGB/pg_dump -Fc -Z zstd:1 -f "$CUT/qmd.dump"
snap "$CUT/live-1.snap"
cmp "$CUT/live-0.snap" "$CUT/live-1.snap" && echo NO_WRITES_DURING_DUMP
rows "$CUT/rows-pre.txt" && wc -l < "$CUT/rows-pre.txt"           # Rollback A's baseline
$PGB/pg_restore --list "$CUT/qmd.dump" | grep -c 'TABLE DATA'   # 7
```

Restore drill on a throwaway local cluster. The database MUST be created in C
locale: the dump does not carry the collation and an en_US database orders
the unique keys differently (R2a F1). Use a free port in 7100-7199, never
7141, and TCP `127.0.0.1` (a `?host=` socket URL is ignored by postgres.js,
R2a F2).

```sh
D=$CUT/drill; P=7166; mkdir -p "$D/sock"
$PGB/initdb -D "$D/data" -U postgres -A trust --locale=C -E UTF8 >/dev/null
cat >> "$D/data/postgresql.conf" <<CONF
port = $P
listen_addresses = '127.0.0.1'
unix_socket_directories = '$D/sock'
extension_control_path = '\$system:/opt/homebrew/Cellar/pgvector/0.8.6/share/postgresql@18'
dynamic_library_path = '\$libdir:/opt/homebrew/Cellar/pgvector/0.8.6/lib/postgresql@18'
CONF
$PGB/pg_ctl -D "$D/data" -l "$D/pg.log" -w start
$PGB/psql -X -h 127.0.0.1 -p $P -U postgres -qc "CREATE ROLE qmd LOGIN"
$PGB/createdb -h 127.0.0.1 -p $P -U postgres -O qmd --locale=C --template=template0 drill
PGOPTIONS='-c maintenance_work_mem=4GB -c max_parallel_maintenance_workers=4' \
  $PGB/pg_restore -h 127.0.0.1 -p $P -U postgres -d drill -j 4 --exit-on-error "$CUT/qmd.dump"
$PGB/psql -X -qAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $P -U postgres -d drill -f "$CUT/snapshot.sql" > "$CUT/drill.snap"
cmp "$CUT/drill.snap" "$CUT/live-1.snap" && echo RESTORE_DRILL_IDENTICAL
```

Record the old build's default-scope answers on the drill copy, for the
post-checks (the old binary is run against the copy, never live, because a
bare old run syncs the empty `index.yml` and deletes registry rows):

```sh
for q in "librarian daemon" "pihole dns record" "forge pr merge"; do
  QMD_BACKEND=postgres QMD_POSTGRES_URL=postgres://qmd@127.0.0.1:$P/drill \
    /opt/homebrew/opt/node@24/bin/node "$CUT/qmd-old/dist/cli/qmd.js" \
    search -n 10 --json "$q" > "$CUT/old-${q// /-}.json"
done
$PGB/pg_ctl -D "$D/data" -m fast stop
```

GO: `NO_WRITES_DURING_DUMP`, `$CUT/rows-pre.txt` written (non-empty), and
`RESTORE_DRILL_IDENTICAL`. Keep `$D` until
step 7 passes, then remove it.

## 5. Migration

```sh
live $PGB/psql -X -v ON_ERROR_STOP=1 -f "$QMD_REPO/migrations/postgres/0001-index-scope.sql"
snap "$CUT/live-2.snap"
mig() { grep -v -E '^(documents|store_collections|store_config)\.idx\||^store_config\.config_hash\|' "$1"; }
both "$CUT/live-1.snap" "$CUT/live-2.snap" && diff <(mig "$CUT/live-1.snap") <(mig "$CUT/live-2.snap") && echo CONTENT_UNCHANGED
diff "$CUT/live-1.snap" "$CUT/live-2.snap"                       # the expected lines only, see GO
for t in documents store_collections store_config; do
  awk -F'|' -v t="$t.idx" '$1 == t { n += $3 } END { print t, n + 0 }' "$CUT/live-1.snap"
  awk -F'|' -v t="$t.idx" '$1 == t { n += $3 } END { print t, n + 0 }' "$CUT/live-2.snap"
done | uniq -c                                                   # 3 lines, each starting "2 "
grep -o "('[^']*'" "$CUT/owner-values.sql" | tr -d "('" | LC_ALL=C sort -u > "$CUT/owner-indexes.txt"
awk -F'|' '$1 == "documents.idx" { print $2 }' "$CUT/live-2.snap" | LC_ALL=C sort | diff "$CUT/owner-indexes.txt" - && echo INDEXES_AS_OWNER_MAP
liveRO $PGB/psql -XAtc "SELECT collection, index_name, count(*) FROM documents GROUP BY 1,2 ORDER BY 1,2" \
  | cut -d'|' -f1,2 | LC_ALL=C sort > "$CUT/owner-live.txt"
sed -E -n "s/^[ ,]*\('([^']*)', '([^']*)'\).*/\2|\1/p" "$CUT/owner-values.sql" | LC_ALL=C sort > "$CUT/owner-map.txt"
[ -s "$CUT/owner-map.txt" ] && diff "$CUT/owner-map.txt" "$CUT/owner-live.txt" && echo OWNER_MAP_MATCH
liveRO $PGB/psql -XAtc "SELECT count(*) FROM documents WHERE index_name IS NULL"   # 0
liveRO $PGB/psql -XAtc "SELECT index_name, count(*), sum(active) FROM documents GROUP BY 1 ORDER BY 1"
liveRO $PGB/psql -XAtc "SELECT index_name FROM documents UNION SELECT index_name FROM store_collections UNION SELECT index_name FROM store_config" \
  | LC_ALL=C sort -u > "$CUT/migrated-indexes.txt"
```

GO: psql rc 0; `CONTENT_UNCHANGED`; `INDEXES_AS_OWNER_MAP`;
`OWNER_MAP_MATCH` (every collection appears exactly once, under the index
the regenerated owner map gives it: a collection split across two indexes or
stamped with the wrong one is a diff line); each `uniq -c`
line starts with `2` (the per-index counts sum to the old total, no row
gained or lost); the NULL count is 0; and the full diff holds only these
expected changes, the ones R2a saw:

- `documents.idx|(none)|N|...` becomes one `documents.idx|<index>|n|...` line
  per owner-map index, the n summing to N.
- `store_collections.idx|(none)|...` becomes one line per index that owns a
  registry row (`development` on the Mini), counts summing to the old one.
- if present, `store_config.idx|(none)|k|H` becomes
  `store_config.idx|development|k|H`, same k and same H. When `store_config`
  holds only `config_hash` there is no such line (rehearsal).
- `store_config.config_hash|(none)|1|...` disappears (the migration deletes the
  only `config_hash` row) and no `store_config.config_hash` line appears.

Every other line (every whole-table hash, every `documents.coll` and
`.outside` line) is byte-identical. Anything else: Rollback A now.

## 6. Install the new binary

`qmd-install` refuses an existing copy it did not build, so move the farm
aside first (it holds only links; the real rollback copy is `$CUT/qmd-old`):

```sh
mv ~/node_modules/@tobilu/qmd ~/node_modules/@tobilu/.qmd-farm-pre-cutover
/Volumes/ThunderBolt/Development/_ob/bin/qmd-install
[ "$(/Volumes/ThunderBolt/Development/_ob/bin/qmd --version)" = "qmd 2.6.3 (${QMD_C:0:7})" ] && echo VERSION_IS_C
grep -c index_name ~/node_modules/@tobilu/qmd/dist/store.js   # > 0
```

## 7. Post-checks

All through `_ob/bin/qmd` (now build C), writers still paused.

```sh
smoke_free() {  # the smoke name and the smoke file's hash must be unused in every index
  [ -s "$CUT/smoke-hashes.txt" ] && [ "$(liveRO $PGB/psql -XAtc "SELECT (SELECT count(*) FROM documents WHERE collection = 'cutover-smoke') + (SELECT count(*) FROM store_collections WHERE name = 'cutover-smoke') + (SELECT count(*) FROM content WHERE hash = '$(cat "$CUT/smoke-hashes.txt")')")" = 0 ] \
    && echo SMOKE_NAME_FREE || { echo "NO GO: cutover-smoke or its hash exists; nothing was written"; return 1; }; }
Q=/Volumes/ThunderBolt/Development/_ob/bin/qmd
$Q --index development status                                   # rc 0, development counts only
for q in "librarian daemon" "pihole dns record" "forge pr merge"; do
  $Q search -n 10 --json "$q" > "$CUT/new-${q// /-}.json"
  python3 "$QMD_REPO/scripts/search-parity.py" -n 10 "$CUT/old-${q// /-}.json" "$CUT/new-${q// /-}.json"
done
snap "$CUT/live-3.snap"; cmp "$CUT/live-2.snap" "$CUT/live-3.snap" && echo READS_WROTE_NOTHING
# Writer smoke test: a NEW collection, never an update of an existing one, so
# no pre-existing row changes and Rollback A stays possible. A scratch config
# copy keeps ~/.config/qmd/development.yml untouched.
mkdir -p "$CUT/smoke" "$CUT/smoke-config"
cp ~/.config/qmd/development.yml "$CUT/smoke-config/development.yml"
QS() { AQMD_VIA_LIBRARIAN=0 QMD_CONFIG_DIR="$CUT/smoke-config" $Q --index development "$@"; }  # never through a daemon that is still up
smoke_new() {  # a fresh smoke file, its hash and the pre-smoke snapshot; never over an attempt not yet cleaned up
  [ ! -e "$CUT/smoke-started" ] || { echo "NO GO: an earlier smoke attempt is not cleaned up; run the cleanup block first"; return 1; }
  printf '# qmd cutover smoke\n\nRunbook 0001 step 7 writer smoke test, run %s-%s.\n' \
    "$(date -u +%s%N)" "$RANDOM" > "$CUT/smoke/cutover-smoke.md" \
    && shasum -a 256 "$CUT/smoke/cutover-smoke.md" | cut -d' ' -f1 > "$CUT/smoke-hashes.txt" \
    && snap "$CUT/live-3s.snap" -v scope=cutover-smoke; }  # unique text, so its hash (qmd's hashContent) cannot pre-exist
cd /Volumes/ThunderBolt/Development
# One chain: a failed step stops every write after it.
smoke_new && smoke_free && touch "$CUT/smoke-started" \
  && QS collection add "$CUT/smoke" --name cutover-smoke --mask '*.md' \
  && [ "$(liveRO $PGB/psql -XAtc "SELECT DISTINCT hash FROM documents WHERE index_name = 'development' AND collection = 'cutover-smoke'")" = "$(cat "$CUT/smoke-hashes.txt")" ] \
  && QS embed -c cutover-smoke && echo SMOKE_WROTE
liveRO $PGB/psql -XAtc "SELECT count(*) FROM documents d JOIN content_vectors cv USING (hash) JOIN vectors v ON v.hash_seq = cv.hash || '_' || cv.seq WHERE d.collection = 'cutover-smoke' AND d.index_name = 'development' AND d.active = 1"   # > 0
snap "$CUT/live-4.snap" -v scope=cutover-smoke
reg() { grep -E '^(store_collections\.idx|store_config\.idx|store_config\.config_hash)\|' "$1" | grep -v -E '^[a-z_.]+\|development\|'; }
both "$CUT/live-3s.snap" "$CUT/live-4.snap" && diff <(reg "$CUT/live-3s.snap") <(reg "$CUT/live-4.snap") && echo OTHER_REGISTRY_CONFIG_SAME
dat() { grep -E '^(documents\.coll|documents\.idx|content\.outside|content_vectors\.outside|vectors\.outside)\|' "$1" \
          | grep -v -E '^documents\.coll\|cutover-smoke\||^documents\.idx\|development\|'; }
both "$CUT/live-3s.snap" "$CUT/live-4.snap" && diff <(dat "$CUT/live-3s.snap") <(dat "$CUT/live-4.snap") && echo OTHER_DATA_SAME
diff "$CUT/live-3s.snap" "$CUT/live-4.snap"                     # the smoke additions only, see GO
```

GO: `SMOKE_NAME_FREE` (a `NO GO` line means a `cutover-smoke` document or
registry row, or a content row with the smoke file's hash, already exists in
some index: stop the smoke test, nothing was written, and rerun it under
another name; a `NO GO` from `smoke_new` means an earlier attempt left its
marker: run the cleanup block below before any rerun, never delete the
marker by hand); status rc 0; every query prints `PARITY_SAME`, `PARITY_TIES` or
`PARITY_CUT` (rc 0; `PARITY_DIFF` is rc 1); `READS_WROTE_NOTHING`; collection
add and embed rc 0 and the added document's hash equal to the one recorded
before the write, together printed as `SMOKE_WROTE`; the smoke count above
0 (the new collection's document, its chunks and at least one persisted
vector exist in index `development`); `OTHER_REGISTRY_CONFIG_SAME`
(registry rows and config values of every index but `development` identical);
`OTHER_DATA_SAME` (every `documents.coll` line but `cutover-smoke`, the
`Development` collection included, every other index's documents, and every
content, chunk and vector row another collection references, identical); and
the full diff changes only these lines: `documents|`, the new
`documents.coll|cutover-smoke|`, `documents.idx|development|`, `content|`,
`content_vectors|`, `vectors|`, `store_collections|`,
`store_collections.idx|development|`, `store_config.config_hash|development|`
(the add re-syncs development's registry and writes its `config_hash`), and
if present `llm_cache|`, `store_config|` and `store_config.idx|development|`.
Any failure: Rollback A.

On GO, remove the smoke collection, prove the store is back to its pre-smoke
state, and only then remove the scratch files:

```sh
cln() { grep -v -E '^store_config\.config_hash\|development\||^llm_cache\|' "$1"; }
smoke_clean && snap "$CUT/live-5.snap" -v scope=cutover-smoke && both "$CUT/live-3s.snap" "$CUT/live-5.snap" \
  && diff <(cln "$CUT/live-3s.snap") <(cln "$CUT/live-5.snap") && echo SMOKE_CLEAN_SAME \
  && rm -r "$CUT/smoke" "$CUT/smoke-config" && rm "$CUT/smoke-started" "$CUT/smoke-hashes.txt"
liveRO $PGB/psql -XAtc "SELECT count(*) FROM documents WHERE collection = 'cutover-smoke'"   # 0
diff "$CUT/live-3s.snap" "$CUT/live-5.snap"                     # allowed lines only, see GO
```

GO: `SMOKE_CLEAN_SAME`. The full diff may show only
`store_config.config_hash|development|` (the add wrote development's
`config_hash` from the scratch config, a copy of `development.yml`) and
`llm_cache|`; any other line means `smoke_clean` left or removed a row: no
GO, writers stay paused, Rollback A. `smoke_clean` deletes only the
`development` index's `cutover-smoke` document and registry row, and content,
chunk and vector rows only for the hashes in `$CUT/smoke-hashes.txt`
(written before any write) and the smoke document's own hash, when no
remaining document references them; without `$CUT/smoke-started` it deletes
nothing, and with the marker but no hash file it refuses: Rollback B. The
marker and hash file are removed only after `SMOKE_CLEAN_SAME`.

Rollback A works only while writers are still paused: once real writers
resume after step 8 they change existing rows, Rollback A's row gate is then
expected to fail, and Rollback B is the path.

`search-parity.py` compares hits by docid and path at the score qmd prints (2
decimals). Hits with one score are a tie group, compared as a set. Only the
lowest group of a full page may differ, and only by hits of exactly that
score (a tie split at the `-n` cut); any other missing or extra hit, or a
score change, is `PARITY_DIFF`. Cases the rehearsal accepted (R2b and the
fix-cutover lane, old vs new on the same migrated copy):

- `PARITY_TIES`, order swaps inside a tie group: q3 `search` #5/#6 at 0.93,
  q5 `search` #8-#10 at 0.95, q5 `vsearch` #9/#10 at 0.65 (R2b); the old
  binary itself flips the q3 tie between runs.
- `PARITY_CUT`, a tie split at the cut: q3 `search` (all collections) old
  ends `#b4a4b7` 0.93, new ends `#d22706` 0.93, ten hits each, every hit
  above 0.93 the same; q5 `search -c Development` old ends `#46728f` 0.95,
  new ends `#e59377` 0.95.

## 8. Resume writers

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.rodaddy.exemplar-librarian.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.rico.qmd-sync.plist
tail -f ~/Library/Logs/exemplar-librarian.err.log   # watch one full cycle
```

Other hosts resume only after they run build C (G5). After a rollback, every
writer, the Mini's included, passes step 9 before it resumes. Remove `$CUT/drill`
after this step; keep `$CUT/qmd.dump` and `$CUT/qmd-old` until CNPG has
taken a base backup after the cutover and a week has passed.

## 9. Resume gate after Rollback A or B

Run on every writer host before its writers start again: the Mini (before
step 8's `launchctl bootstrap` lines) and each host on the G5 list. A writer
resumes only on `RESUME_OK`. A host still on build C, or on any build whose
hashes differ from the rollback snapshot, stays paused until its owner
installs the `$CUT/qmd-old` copy there and passes this gate.

```sh
. "$CUT/resume-check.sh"   # written in step 2
qmd_resume_check /Volumes/ThunderBolt/Development/_ob/bin/qmd ~/node_modules/@tobilu/qmd
```

For another host, its owner copies `$CUT/resume-check.sh` there, sources it,
and runs `qmd_resume_check` with that host's qmd command and installed
package dir; the owner reports the printed line and `RESUME_OK` or `HOLD`.

## Rollbacks

Pick the first one that applies. Each starts with step 3 (writers paused,
no foreign sessions).

### Rollback A: backout SQL plus the binary snapshot (minutes)

When: a post-check failed, writers are still paused since step 3 (after step
8 resumed them the row gate is expected to fail: use Rollback B), and no
second index has written rows that collide under the old keys (the backout
refuses if one has).

First remove step 7's smoke rows (added rows, which `ROWS_PRESERVED` allows;
`smoke_clean` from section 0 deletes nothing when step 7 never reached
`collection add`, and nothing more when it already cleaned up) and what other indexes wrote after the cutover. Only names on the G5
list that the migration did not create are deleted; a name that is neither
migrated nor on the G5 list is an unknown writer, and that is Rollback B:

```sh
smoke_clean
liveRO $PGB/psql -XAtc "SELECT count(*) FROM documents WHERE collection = 'cutover-smoke'"   # 0
liveRO $PGB/psql -XAtc "SELECT index_name FROM documents UNION SELECT index_name FROM store_collections UNION SELECT index_name FROM store_config" \
  | LC_ALL=C sort -u | LC_ALL=C comm -23 - "$CUT/migrated-indexes.txt" > "$CUT/added-indexes.txt"
LC_ALL=C sort -u "$CUT/other-writer-indexes.txt" | LC_ALL=C comm -23 "$CUT/added-indexes.txt" -   # must print nothing
while read -r ix; do
  live $PGB/psql -X -v ON_ERROR_STOP=1 -v ix="$ix" -f - <<'SQL'
BEGIN;
DELETE FROM documents         WHERE index_name = :'ix';
DELETE FROM store_collections WHERE index_name = :'ix';
DELETE FROM store_config      WHERE index_name = :'ix';
COMMIT;
SQL
done < "$CUT/added-indexes.txt"
```

Then the backout and the binary:

```sh
live $PGB/psql -X -v ON_ERROR_STOP=1 -f "$QMD_REPO/migrations/postgres/0001-index-scope-backout.sql"
mv ~/node_modules/@tobilu/qmd ~/node_modules/@tobilu/.qmd-new-rolled-back
cp -R "$CUT/qmd-old" ~/node_modules/@tobilu/qmd
shasum -a 256 ~/node_modules/@tobilu/qmd/dist/store.js          # = sha256_store in SNAPSHOT.txt
/Volumes/ThunderBolt/Development/_ob/bin/qmd --index development status   # rc 0 with counts
snap "$CUT/rollback-a.snap"; diff "$CUT/live-1.snap" "$CUT/rollback-a.snap"   # llm_cache| at most
both "$CUT/live-1.snap" "$CUT/rollback-a.snap" && diff <(grep -v '^llm_cache|' "$CUT/live-1.snap") <(grep -v '^llm_cache|' "$CUT/rollback-a.snap") && echo ROLLBACK_A_SNAP_SAME
rm -f "$CUT/rows-post.txt" "$CUT/rows-lost.txt"                 # a stale file must never pass the gate
# Every step must succeed: an unreadable file or a failed comm prints no ROWS_PRESERVED.
rows "$CUT/rows-post.txt" \
  && [ -s "$CUT/rows-pre.txt" ] && [ -s "$CUT/rows-post.txt" ] \
  && LC_ALL=C comm -13 "$CUT/rows-pre.txt" "$CUT/rows-post.txt" \
  && LC_ALL=C comm -23 "$CUT/rows-pre.txt" "$CUT/rows-post.txt" > "$CUT/rows-lost.txt" \
  && [ ! -s "$CUT/rows-lost.txt" ] && echo ROWS_PRESERVED      # comm -13 lists rows added after the cutover: review, not a failure
```

GO: backout rc 0; `ROWS_PRESERVED` (every row that existed at step 4 is
present with the same fingerprint; `rows-lost.txt` lists any row lost or
changed, and the `comm -13` lines are rows a writer added after the cutover,
listed for the operator only). No `ROWS_PRESERVED`, whether the gate failed or
could not run: Rollback B. `ROLLBACK_A_SNAP_SAME`: the full diff may show
only the `llm_cache|` line (the smoke embed and the reads may add cache rows);
everything else must be empty, because `smoke_clean` removed step 7's rows
and the old binary's `status` rewrites `store_config.config_hash|(none)|1|`
identically, so that line stays (rehearsal). Every `.outside|` and every
`documents.coll|` line is identical. No `ROLLBACK_A_SNAP_SAME`: Rollback B.
Check `status`, not only a search: an old binary that cannot read the store
can print "No results found" with rc 0 (R2a F2). Then step 9, then step 8 for
each writer that printed `RESUME_OK`.

### Rollback B: full restore from the dump (minutes to tens of minutes)

When: a snapshot diff shows lost or altered rows, Rollback A printed no
`ROWS_PRESERVED`, Rollback A refused or failed, or writers already resumed
after step 8.

Binary first, decided by the step 9 check, not by which rollback ran
before: on `HOLD` the installed copy moves aside to a new timestamped name
(never into an existing directory) and `$CUT/qmd-old` is copied in; the
re-check must print `RESUME_OK`.

```sh
. "$CUT/resume-check.sh"   # written in step 2
QCMD=/Volumes/ThunderBolt/Development/_ob/bin/qmd
QPKG=~/node_modules/@tobilu/qmd
r="$(qmd_resume_check "$QCMD" "$QPKG")"; echo "$r"
case "$r" in
  *RESUME_OK) echo BINARY_ALREADY_OLD ;;
  *) ASIDE="$(dirname "$QPKG")/.qmd-rolled-back-$(date -u +%Y%m%dT%H%M%SZ)"
     [ ! -e "$ASIDE" ] && { [ ! -e "$QPKG" ] || mv "$QPKG" "$ASIDE"; } && cp -R "$CUT/qmd-old" "$QPKG" ;;
esac
qmd_resume_check "$QCMD" "$QPKG"                                 # RESUME_OK
```

Then restore in place into the existing `qmd` database, which keeps its C
collation (never into a freshly created database with another locale, R2a
F1). The `vector` extension is not owned by `qmd`, so leave it out of the list:

```sh
$PGB/pg_restore --list "$CUT/qmd.dump" | grep -v ' EXTENSION ' > "$CUT/restore.list"
# The HNSW rebuild dominates and spills to disk when maintenance_work_mem is
# small: 7.9 min in place at 4 GB with 2 workers (5 min with 4 workers as
# postgres), 51 min at the 64 MB default (rehearsals). 1 GB fits the general
# pod (4 Gi limit, 1 GB shared_buffers); live at 1 GB is not measured and slower.
PGOPTIONS='-c maintenance_work_mem=1GB -c max_parallel_maintenance_workers=2' \
PGPASSWORD="$(security find-generic-password -s qmd-postgres -a qmd -w)" \
  $PGB/pg_restore -h 10.71.20.167 -p 5432 -U qmd -d qmd --clean --if-exists \
  --exit-on-error -j 4 -L "$CUT/restore.list" "$CUT/qmd.dump"
snap "$CUT/rollback-b.snap"; cmp "$CUT/live-1.snap" "$CUT/rollback-b.snap" && echo RESTORED_IDENTICAL
/Volumes/ThunderBolt/Development/_ob/bin/qmd --index development status
```

GO: the binary re-check `RESUME_OK`, `RESTORED_IDENTICAL` and status rc 0. Everything written after the dump
is gone; re-run the librarian's update to re-index it. Then step 9, then step
8 for each writer that printed `RESUME_OK`.

### Rollback C: CNPG point-in-time recovery (last resort)

When: the dump is lost or unreadable. Live infra: this is an infra-seat
change. File it, do not run it from a dev session:

```sh
PITR_TIME="$(date -u -r $(( $(stat -f %m "$CUT/live-0.snap") - 60 )) +%Y-%m-%dT%H:%M:%SZ)"
echo "$PITR_TIME"                                # live-0.snap time minus one minute, UTC
board-task --template > "$CUT/pitr-req.md"       # fill in Target, Change, Done means, Authority
board-task create "Infra request: PITR qmd from CNPG general to $PITR_TIME" --body-file "$CUT/pitr-req.md"
```

The request: recover into a NEW cluster in namespace `databases` (never over
`general`, which serves other tenants), from the object store `general`
(`s3://cnpg-backups/`, Garage `http://10.71.20.230:3900`, secret
`cnpg-backup-garage`, retention 14 d), with
`bootstrap.recovery.recoveryTarget.targetTime` = `$PITR_TIME`. Shape: the recovery `Cluster` in rtech-infra
`_DOCS/runbooks/upgrade-listmonk-6-20261015.md`, with `serverName: general`,
`database: qmd`, `owner: qmd`. Then `pg_dump -Fc` the recovered `qmd`
database into `$CUT/qmd-pitr.dump` and run Rollback B with that file. Remove
the recovery cluster after. Not rehearsed.

## Rehearsal record

| Check | Result | Where |
|---|---|---|
| dump, restore drill (C locale), migration, backout x2, old binary after backout | identical snapshots | R2a |
| new build: update, embed, second writer, get/ls/status | pass | R2b |
| default search: NEW on the migrated copy vs OLD on the same copy, 5 queries x search/vsearch/scoped, plus query x2 | search and vsearch: 13 exact, 4 equal-score order swaps, 2 split ties at the -n cut, 1 where OLD returned 0 hits and NEW the 10 OLD returns on the pristine copy (HNSW neighbours mostly inactive). `query`: identical to OLD once the vector loop change is removed, so its differences come only from that fix | fix/cutover-blockers |
| reads (`search`, `vsearch`, `status`, `ls` with `--index ref-king-skippy`, `--index global_docs_instructions`) leave the registry and snapshot unchanged | unchanged | fix/cutover-blockers |
| Rollback A as role qmd (backout twice, then the binary snapshot reads) | backout rc 0 twice, 0 `index_name` columns left, documents/content/vectors identical to pristine; snapshot binary `status` and `search` rc 0 | fix/cutover-blockers |
| Rollback B as role qmd (in-place `pg_restore --clean`, no extension entries), after migrate + backout + re-migrate | rc 0, snapshot IDENTICAL to pristine, old binary `status` rc 0; 3037 s at the 64 MB maintenance_work_mem default (HNSW build); 7.9 min in place at 4 GB with 2 workers (5 min with 4 workers as postgres); live at 1 GB not measured | fix/cutover-blockers, r3 |
| unfiltered `vsearch` timing | 0.4-0.5 s for 5 unfiltered queries; the forced exact-scan fallback (taken when the nearest neighbours are mostly inactive documents: widen k to 800, then scan all 604 k vectors) about 3 s | r3 |
| binary snapshot of a symlink-farm install, source moved aside | `--version` and `status` rc 0 from the copy; `cp -a` of the farm fails | fix/cutover-blockers |
