#!/usr/bin/env bash
# Build the E2E image and run it headlessly. Stages a temp build context that
# mirrors the monorepo layout (the plugin uses `file:../../common/standard-*`
# deps that live outside this repo, so the context must reach them), excluding
# heavy/generated dirs. Artifacts (dumps/, e2e-run.log, and regenerated
# goldens) are written back to docker-artifacts/ on the host.
#
# Usage:
#   docker/build-and-run.sh                          # build + run the E2E
#   E2E_REGEN_GOLDENS=1 docker/build-and-run.sh      # regenerate goldens
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PARENT_DIR="$(dirname "$REPO_DIR")"
# The monorepo root (contains obsidian/ and common/) — the staged build
# context mirrors this layout so the file: deps resolve.
MONO_DIR="$(dirname "$PARENT_DIR")"
IMAGE="${BUG_COLLECTOR_E2E_IMAGE:-bug-collector-e2e}"
OUT_DIR="$REPO_DIR/docker-artifacts"
# Container-specific goldens live here (committed), separate from any host
# goldens: a container is a FIXED render environment, so these are the
# reproducible ones. Bind-mounted over the container's golden dir.
GOLDEN_DIR="$REPO_DIR/docker/__golden__"
CONTAINER_GOLDEN_DIR="/workspace/obsidian/obsidian-bug-collector/tests/__goldens__"

# The AppImage is not committed (100MB GitHub limit) — fetch it if missing so
# the staged context contains it for the Dockerfile's extract step.
"$REPO_DIR/scripts/fetch_obsidian.sh"

CTX="$(mktemp -d)"
cleanup() { rm -rf "$CTX"; }
trap cleanup EXIT

echo ">> Staging build context in $CTX"
stage_pkg() {
  # $1 is the repo path relative to the monorepo root (e.g.
  # obsidian/obsidian-bug-collector, common/standard-ts-lib); the staged
  # context keeps that layout so the file: deps resolve unchanged.
  local pkg="$1"
  [ -d "$MONO_DIR/$pkg" ] || { echo "!! missing sibling repo: $MONO_DIR/$pkg" >&2; exit 1; }
  mkdir -p "$CTX/$pkg"
  # tar-pipe with excludes: portable and doesn't copy the excluded trees.
  tar -C "$MONO_DIR/$pkg" \
      --exclude='./node_modules' \
      --exclude='./.git' \
      --exclude='./squashfs-root' \
      --exclude='./dumps' \
      --exclude='./dist' \
      --exclude='./docker-artifacts' \
      --exclude='./e2e-run.log' \
      --exclude='./test_vault' \
      --exclude='./coverage' \
      -cf - . | tar -C "$CTX/$pkg" -xf -
}
stage_pkg obsidian/obsidian-bug-collector
stage_pkg common/standard-obsidian-lib
stage_pkg common/standard-ts-lib

echo ">> Building image: $IMAGE"
docker build -t "$IMAGE" -f "$REPO_DIR/docker/Dockerfile" "$CTX"

echo ">> Running E2E (headless, Xvfb)"
mkdir -p "$OUT_DIR" "$GOLDEN_DIR"

# Bind-mount the throwaway vault into docker-artifacts/ so the exact archive
# the run produced (and the whole vault state) survives on the host for
# inspection. Wiped before each run; the runner empties its CONTENTS rather
# than the dir, since a mount point cannot be removed (EBUSY).
VAULT_DIR="$OUT_DIR/test_vault"
echo ">> Wiping $VAULT_DIR (vault will be inspectable there after the run)"
rm -rf "$VAULT_DIR"
mkdir -p "$VAULT_DIR"

docker run --rm \
  --shm-size=512m \
  -e E2E_REGEN_GOLDENS="${E2E_REGEN_GOLDENS:-}" \
  -e E2E_STRICT_VISUAL="${E2E_STRICT_VISUAL:-}" \
  -v "$OUT_DIR:/out" \
  -v "$GOLDEN_DIR:$CONTAINER_GOLDEN_DIR" \
  -v "$VAULT_DIR:/workspace/obsidian/obsidian-bug-collector/test_vault" \
  "$IMAGE" "$@"

echo ">> Done. Artifacts in $OUT_DIR (dumps/, e2e-run.log, test_vault/); goldens in $GOLDEN_DIR"
