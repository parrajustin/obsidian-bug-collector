#!/bin/bash
# Releases a new version of the bug-collector plugin for the BRAT-fork
# tar.gz flow (see /home/jrparra/git/MonoParra/PACKAGE.md):
#   1. bumps the version in manifest.json, package.json and versions.json
#   2. runs tests and builds dist/ (which emits bug-collector-<version>.tar.gz)
#   3. commits the bump, tags it with the BARE version (BRAT matches
#      release tag_name === manifest.version, so no "v" prefix) and pushes
#   4. creates the GitHub release with the tarball plus loose
#      main.js/manifest.json/styles.css as a classic-flow fallback
set -euo pipefail
cd "$(dirname "$0")"

usage() {
  echo "Usage: $0 [patch|minor|major|<version>]"
  echo "  patch|minor|major  bump the manifest.json version (default: patch)"
  echo "  <version>          explicit version, e.g. 1.2.3 (no leading v)"
  echo ""
  echo "Env: SKIP_TESTS=1 to skip npm test, ALLOW_BRANCH=1 to release off main"
  exit 1
}

BUMP="${1:-patch}"
case "$BUMP" in -h|--help) usage ;; esac

# --- preflight ---------------------------------------------------------------
command -v gh >/dev/null 2>&1 || { echo "error: GitHub CLI (gh) is required"; exit 1; }
command -v pnpm >/dev/null 2>&1 || { echo "error: pnpm is required"; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "error: gh is not authenticated (gh auth login)"; exit 1; }

# Pass the repo to gh explicitly rather than letting it infer one: on forks (and
# any checkout with more than one remote) gh bails with "No default remote
# repository has been set" — which would only surface at the very last step,
# after tagging and pushing.
REPO_SLUG=$(git remote get-url origin |
  sed -E 's#^(git@github\.com:|ssh://git@github\.com/|https://github\.com/)##; s#\.git$##')
case "$REPO_SLUG" in
  */*) ;;
  *) echo "error: could not derive owner/repo from origin ($REPO_SLUG)"; exit 1 ;;
esac
gh repo view "$REPO_SLUG" >/dev/null 2>&1 || {
  echo "error: gh cannot reach $REPO_SLUG (wrong account, or no access?)"
  exit 1
}

if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "error: working tree is not clean, commit or stash first"
  exit 1
fi

BRANCH=$(git rev-parse --abbrev-ref HEAD)
if [ "$BRANCH" != "main" ] && [ "${ALLOW_BRANCH:-}" != "1" ]; then
  echo "error: on branch '$BRANCH' — BRAT reads manifest.json from the default"
  echo "branch HEAD, so releases must go out from main (ALLOW_BRANCH=1 to override)"
  exit 1
fi

# Sync with the remote BEFORE deciding anything, so the checks below see
# commits that already exist upstream instead of failing at push time, after
# the whole build has run.
#
# Deliberately NOT --tags: if a previous run left a local tag pointing at a
# different commit than the remote's tag of the same name, fetching tags fails
# with "would clobber existing tag" and (under set -e) kills the release before
# it prints anything useful. Remote tags are queried with ls-remote below,
# which never touches the local tag namespace.
echo "Fetching origin..."
if ! git fetch --prune origin; then
  echo "error: could not fetch origin — check network/SSH auth and retry"
  exit 1
fi

UPSTREAM="origin/$BRANCH"
if git rev-parse -q --verify "refs/remotes/$UPSTREAM" >/dev/null; then
  BEHIND=$(git rev-list --count "HEAD..$UPSTREAM")
  if [ "$BEHIND" -ne 0 ]; then
    echo "error: local $BRANCH is $BEHIND commit(s) behind $UPSTREAM"
    echo "run 'git pull --rebase' first"
    exit 1
  fi
fi

CURRENT=$(node -p "require('./manifest.json').version")
PLUGIN_ID=$(node -p "require('./manifest.json').id")

case "$BUMP" in
  patch|minor|major)
    NEW_VERSION=$(node -e "
      const [ma, mi, pa] = '$CURRENT'.split('.').map(Number);
      const out = { major: [ma+1,0,0], minor: [ma,mi+1,0], patch: [ma,mi,pa+1] };
      console.log(out['$BUMP'].join('.'));
    ")
    ;;
  *)
    echo "$BUMP" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || {
      echo "error: '$BUMP' is not patch/minor/major or a bare x.y.z version"
      usage
    }
    NEW_VERSION="$BUMP"
    ;;
esac

if git rev-parse -q --verify "refs/tags/$NEW_VERSION" >/dev/null; then
  echo "error: tag $NEW_VERSION already exists locally"
  echo "if it is a leftover from an aborted run: git tag -d $NEW_VERSION"
  exit 1
fi
if git ls-remote --exit-code --tags origin "refs/tags/$NEW_VERSION" >/dev/null 2>&1; then
  echo "error: tag $NEW_VERSION already exists on origin — that version is done."
  echo "Pick a higher version, or add assets to the existing release:"
  echo "  gh release upload $NEW_VERSION dist/${PLUGIN_ID}-$NEW_VERSION.tar.gz --repo $REPO_SLUG"
  exit 1
fi

echo "Releasing $CURRENT -> $NEW_VERSION"

# --- install deps + test (before touching any version files) -----------------
echo "Installing dependencies..."
pnpm install --frozen-lockfile

if [ "${SKIP_TESTS:-}" != "1" ]; then
  echo "Running tests..."
  pnpm run test
fi

# --- bump version files ------------------------------------------------------
# from here until the release commit, revert the bump on any failure (including
# explicit exit 1, which ERR traps miss) so the working tree stays clean
BUMPED=0
cleanup() {
  local status=$?
  if [ "$status" -ne 0 ] && [ "$BUMPED" -eq 1 ]; then
    echo "error: release failed, reverting version bump"
    git checkout -- manifest.json package.json
    if git ls-files --error-unmatch versions.json >/dev/null 2>&1; then
      git checkout -- versions.json
    else
      rm -f versions.json
    fi
  fi
}
trap cleanup EXIT
BUMPED=1
# manifest.json (tabs) and package.json (2 spaces) keep their own indentation;
# versions.json maps plugin version -> minAppVersion (Obsidian convention)
node - "$NEW_VERSION" <<'EOF'
const fs = require("fs");
const version = process.argv[2];

const rewrite = (file, mutate) => {
  const text = fs.readFileSync(file, "utf8");
  const indent = /\n(\s+)/.exec(text)?.[1] ?? "\t";
  const json = JSON.parse(text);
  mutate(json);
  fs.writeFileSync(file, JSON.stringify(json, null, indent) + "\n");
};

rewrite("manifest.json", (m) => { m.version = version; });
rewrite("package.json", (p) => { p.version = version; });

const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
const versions = fs.existsSync("versions.json")
  ? JSON.parse(fs.readFileSync("versions.json", "utf8"))
  : {};
versions[version] = manifest.minAppVersion;
fs.writeFileSync("versions.json", JSON.stringify(versions, null, "\t") + "\n");
EOF

# --- build (after the bump so the tarball carries the new version) -----------
echo "Building dist/..."
pnpm run build

# --- verify the tarball the BRAT fork will install ---------------------------
PLUGIN_ID=$(node -p "require('./manifest.json').id")
TARBALL="dist/${PLUGIN_ID}-${NEW_VERSION}.tar.gz"
[ -f "$TARBALL" ] || { echo "error: build did not produce $TARBALL"; exit 1; }

# list once into a variable: piping tar into grep -q makes tar fail with
# SIGPIPE under pipefail when grep exits at the first match
TARBALL_LISTING=$(tar -tzf "$TARBALL")
# main.js + manifest.json are required at the archive root by the fork;
# styles.css is a runtime file Obsidian loads, so it must ship too
for required in main.js manifest.json styles.css; do
  grep -qx "$required" <<< "$TARBALL_LISTING" || {
    echo "error: $TARBALL is missing $required at the archive root"
    exit 1
  }
done

TARBALL_VERSION=$(tar -xzOf "$TARBALL" manifest.json | node -p "JSON.parse(fs.readFileSync(0)).version")
[ "$TARBALL_VERSION" = "$NEW_VERSION" ] || {
  echo "error: tarball manifest version ($TARBALL_VERSION) != $NEW_VERSION"
  exit 1
}

# the bundle must stay free of BUNDLE-LEVEL Node builtins — Obsidian mobile
# has no Node runtime, so an externalized require("zlib")/require("fs") breaks
# the plugin there. window.require(...) is Obsidian's desktop escape hatch and
# is fine (it is only reachable behind a Platform.isDesktop guard).
node - <<'EOF'
const fs = require("fs");
const bundle = fs.readFileSync("dist/main.js", "utf8");
const pattern =
  /(?<![\w.])require\("(zlib|fs|path|crypto|http|https|stream|util|os|child_process)"\)/g;
const hits = [...new Set([...bundle.matchAll(pattern)].map((m) => m[1]))];
if (hits.length > 0) {
  console.error(`error: dist/main.js bundles Node builtins: ${hits.join(", ")}`);
  console.error("Obsidian mobile has no Node runtime — use window.require behind Platform.isDesktop");
  process.exit(1);
}
EOF

# --- commit, tag, push -------------------------------------------------------
git add manifest.json package.json versions.json
git commit -m "chore: release $NEW_VERSION"
BUMPED=0
git tag "$NEW_VERSION"
# --atomic: never leave the branch pushed but the tag rejected (or vice versa)
git push --atomic origin HEAD "$NEW_VERSION"

# --- github release ----------------------------------------------------------
# the tarball is what the BRAT fork installs; loose main.js/manifest.json/
# styles.css are the fallback for the classic fixed-file flow
echo "Creating GitHub release $NEW_VERSION..."
gh release create "$NEW_VERSION" \
  "$TARBALL" \
  dist/main.js \
  dist/manifest.json \
  dist/styles.css \
  --repo "$REPO_SLUG" \
  --title "Release $NEW_VERSION" \
  --notes "Release $NEW_VERSION"

echo "Released $NEW_VERSION successfully!"
