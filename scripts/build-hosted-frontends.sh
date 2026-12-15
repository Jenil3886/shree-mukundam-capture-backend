#!/bin/sh
set -eu

: "${STUDIO_ORIGIN:?Set STUDIO_ORIGIN to the backend Web Service HTTPS origin}"
: "${SITE_ORIGIN:?Set SITE_ORIGIN to the existing public website HTTPS origin}"

backend_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
frontend_dir=${HOSTED_FRONTENDS_DIR:-$backend_dir/build/frontends}
case "$frontend_dir" in
  /*) ;;
  *) frontend_dir="$backend_dir/$frontend_dir" ;;
esac
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

checkout() {
  workspace=$1
  repository=$2
  revision=$3
  case "$revision" in
    ''|*[!0-9a-f]*) printf 'Set a full commit SHA for %s\n' "$repository" >&2; exit 1 ;;
  esac
  if [ "${#revision}" -ne 40 ]; then
    printf 'Set a full commit SHA for %s\n' "$repository" >&2
    exit 1
  fi
  git init -q "$workspace"
  git -C "$workspace" fetch -q --depth=1 "https://github.com/Jenil3886/$repository.git" "$revision"
  git -C "$workspace" checkout -q --detach FETCH_HEAD
}

studio=${STUDIO_SOURCE_DIR:-$scratch/studio}
portfolio=${PORTFOLIO_SOURCE_DIR:-$scratch/portfolio}
if [ -z "${STUDIO_SOURCE_DIR:-}" ]; then
  checkout "$studio" shree-mukundam-studio "${STUDIO_GIT_REF:-}"
fi
if [ -z "${PORTFOLIO_SOURCE_DIR:-}" ]; then
  checkout "$portfolio" shree-mukundam-capture "${PORTFOLIO_GIT_REF:-}"
fi

# Build production output from pinned source. Both apps call the same /api.
(
  cd "$studio"
  npm ci --include=dev
  VITE_API_BASE_URL=/api VITE_STUDIO_CANONICAL_URL= VITE_PORTFOLIO_URL="$SITE_ORIGIN" VITE_PORTFOLIO_EDITOR_URL=/portfolio/ \
    npm run build -- --outDir "$scratch/studio-dist"
)
(
  cd "$portfolio"
  npm ci --include=dev
  VITE_API_BASE_URL=/api VITE_STUDIO_URL="$STUDIO_ORIGIN" \
    VITE_PUBLIC_SITE_URL="$SITE_ORIGIN" VITE_PORTFOLIO_EDITOR_URL= \
    npm run build -- --base=/portfolio/ --outDir "$scratch/portfolio-dist"
)
mkdir -p "$frontend_dir/studio" "$frontend_dir/portfolio"
cp -R "$scratch/studio-dist/." "$frontend_dir/studio/"
cp -R "$scratch/portfolio-dist/." "$frontend_dir/portfolio/"
