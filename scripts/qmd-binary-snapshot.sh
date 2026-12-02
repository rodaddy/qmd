#!/opt/homebrew/bin/bash
# Copy the qmd that is installed RIGHT NOW into a self-contained, runnable dir.
#
#   scripts/qmd-binary-snapshot.sh <dest> [<install-dir>]
#
# <install-dir> defaults to ~/node_modules/@tobilu/qmd, the dir _ob/bin/qmd
# runs. On the Mini that dir is a symlink farm into Development/qmd, and node
# runs the realpath, so the code that actually runs is <checkout>/dist plus
# <checkout>/node_modules. A `cp -a` of the farm keeps only links (R2b F4).
# This copies the realpath's package.json, dist and node_modules with every
# link dereferenced, refuses if any link is left, and proves the copy runs:
#   node <dest>/dist/cli/qmd.js --version
# Rollback use: put <dest> where _ob/bin/qmd looks (runbook 0001, Rollback A).
# <dest>/SNAPSHOT.txt records the source and the dist hashes: `--version`
# reads the commit from a git checkout, so it cannot tell old from new (R2a F3).
# Exit: 0 copied and runs, 1 refused or the copy does not run, 3 bad usage.
set -euo pipefail
dest=${1:-}
inst=${2:-$HOME/node_modules/@tobilu/qmd}
[ -n "$dest" ] || { echo "usage: $0 <dest> [<install-dir>]" >&2; exit 3; }
[ -e "$dest" ] && { echo "refused: $dest exists" >&2; exit 1; }
node=${QMD_NODE:-/opt/homebrew/opt/node@24/bin/node}
[ -x "$node" ] || node=$(command -v node)

entry=$(realpath "$inst/dist/cli/qmd.js")
root=${entry%/dist/cli/qmd.js}
[ -f "$root/package.json" ] && [ -d "$root/node_modules" ] ||
  { echo "refused: $root has no package.json or node_modules" >&2; exit 1; }

tmp="$dest.partial.$$"
mkdir -p "$tmp"
trap 'rm -rf "$tmp"' EXIT
cp -Lp "$root/package.json" "$tmp/"
cp -RLp "$root/dist" "$tmp/dist"
cp -RLp "$root/node_modules" "$tmp/node_modules"
if [ -n "$(find "$tmp" -type l | head -1)" ]; then
  echo "refused: symlinks left in the copy" >&2; exit 1
fi

{
  echo "source_install: $inst"
  echo "source_root: $root"
  echo "source_head: $(git -C "$root" rev-parse HEAD 2>/dev/null || echo none) (checkout HEAD, not proof of what dist was built from)"
  echo "dist_built: $(date -r "$root/dist/cli/qmd.js" +%Y-%m-%dT%H:%M:%S)"
  echo "sha256_cli: $(shasum -a 256 "$tmp/dist/cli/qmd.js" | cut -d' ' -f1)"
  echo "sha256_store: $(shasum -a 256 "$tmp/dist/store.js" | cut -d' ' -f1)"
  echo "index_name_refs_in_store_js: $(grep -c index_name "$tmp/dist/store.js" || true)"
  echo "node: $("$node" --version)"
  echo "taken: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$tmp/SNAPSHOT.txt"

"$node" "$tmp/dist/cli/qmd.js" --version >/dev/null ||
  { echo "refused: the copy does not run" >&2; exit 1; }
mv "$tmp" "$dest"
trap - EXIT
cat "$dest/SNAPSHOT.txt"
