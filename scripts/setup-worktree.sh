#!/bin/sh
set -eu

export PATH="$HOME/.bun/bin:$PATH"

WORKTREE_ROOT="$(git rev-parse --show-toplevel)"
cd "$WORKTREE_ROOT"

MAIN_ROOT="$(git worktree list --porcelain | awk '/^worktree / { print substr($0, 10); exit }')"
if [ -z "$MAIN_ROOT" ] || [ "$MAIN_ROOT" = "$WORKTREE_ROOT" ]; then
  echo "setup-worktree: already in main worktree ($WORKTREE_ROOT); ensuring Tinymist and shared build."
  bun run setup:tinymist
  bun run build:shared
  exit 0
fi

COW=""
PROBE_FILE=".cow-probe.$$"
trap 'rm -f "$PROBE_FILE"' EXIT INT TERM
if [ "$(uname -s)" = "Darwin" ]; then
  if cp -c "$MAIN_ROOT/package.json" "$PROBE_FILE" 2>/dev/null; then
    COW="darwin"
  fi
else
  if cp --reflink=always "$MAIN_ROOT/package.json" "$PROBE_FILE" 2>/dev/null; then
    COW="linux"
  fi
fi
rm -f "$PROBE_FILE"

clone_dir() {
  rel="$1"
  [ -d "$MAIN_ROOT/$rel" ] || return 1
  [ -e "$rel" ] && return 0
  mkdir -p "$(dirname "$rel")"
  case "$COW" in
    darwin)
      cp -cR "$MAIN_ROOT/$rel" "$rel"
      ;;
    linux)
      cp -a --reflink=always "$MAIN_ROOT/$rel" "$rel"
      ;;
    *)
      return 1
      ;;
  esac
}

if [ -n "$COW" ] && [ -d "$MAIN_ROOT/node_modules" ]; then
  echo "setup-worktree: CoW reflinks supported ($COW); cloning node_modules from $MAIN_ROOT"
  for dir in node_modules packages/shared/node_modules apps/desktop/node_modules apps/extension/node_modules; do
    clone_dir "$dir" || true
  done
  if ! cmp -s "$MAIN_ROOT/bun.lock" bun.lock; then
    echo "setup-worktree: bun.lock differs from main worktree; syncing dependencies"
    bun install --frozen-lockfile --prefer-offline
  fi
else
  if [ -z "$COW" ]; then
    echo "setup-worktree: filesystem does not support CoW reflinks; falling back to Bun hardlink install"
  else
    echo "setup-worktree: main worktree has no node_modules; running Bun install"
  fi
  bun install --frozen-lockfile --prefer-offline
fi

if [ ! -d apps/desktop/resources/tinymist ]; then
  if clone_dir apps/desktop/resources/tinymist; then
    echo "setup-worktree: CoW-cloned Tinymist binary from main worktree"
  elif [ -d "$MAIN_ROOT/apps/desktop/resources/tinymist" ]; then
    mkdir -p apps/desktop/resources
    if cp -al "$MAIN_ROOT/apps/desktop/resources/tinymist" apps/desktop/resources/tinymist 2>/dev/null; then
      echo "setup-worktree: hardlinked Tinymist binary from main worktree"
    else
      cp -a "$MAIN_ROOT/apps/desktop/resources/tinymist" apps/desktop/resources/tinymist
      echo "setup-worktree: copied Tinymist binary from main worktree"
    fi
  fi
fi

bun run setup:tinymist
bun run build:shared
