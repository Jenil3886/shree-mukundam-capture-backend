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

render_production=false
if [ "${RENDER:-}" = true ] &&
  [ "${RENDER_GIT_BRANCH:-}" = Production ] &&
  [ "${RENDER_EXTERNAL_HOSTNAME:-}" = shree-capture-api.onrender.com ]; then
  render_production=true
fi

studio=${STUDIO_SOURCE_DIR:-$scratch/studio}
portfolio=${PORTFOLIO_SOURCE_DIR:-$scratch/portfolio}
checkout_production() {
  git init -q "$1"
  git -C "$1" fetch -q --depth=1 "https://github.com/Jenil3886/$2.git" refs/heads/Production
  git -C "$1" checkout -q --detach FETCH_HEAD
}

if [ "$render_production" = true ]; then
  studio=$scratch/studio
  portfolio=$scratch/portfolio
  checkout_production "$studio" shree-mukundam-studio
  checkout_production "$portfolio" shree-mukundam-capture
elif [ -z "${STUDIO_SOURCE_DIR:-}" ]; then
  checkout "$studio" shree-mukundam-studio "${STUDIO_GIT_REF:-}"
fi
if [ "$render_production" = false ] && [ -z "${PORTFOLIO_SOURCE_DIR:-}" ]; then
  checkout "$portfolio" shree-mukundam-capture "${PORTFOLIO_GIT_REF:-}"
fi

studio_commit=$(git -C "$studio" rev-parse HEAD)
backend_commit=$(git -C "$backend_dir" rev-parse HEAD)
portfolio_commit=$(git -C "$portfolio" rev-parse HEAD)
printf 'Building hosted Studio %s with backend %s and portfolio %s\n' "$studio_commit" "$backend_commit" "$portfolio_commit"

# Both authenticated apps call the same /api.
(
  cd "$studio"
  npm ci --include=dev
  if [ "$render_production" = true ]; then
    npm run lint
    npm test
  fi
  VITE_API_BASE_URL=/api VITE_STUDIO_CANONICAL_URL= VITE_PORTFOLIO_URL="$SITE_ORIGIN" VITE_PORTFOLIO_EDITOR_URL=/portfolio/ \
    npm run build -- --outDir "$scratch/studio-dist"
)
(
  cd "$portfolio"
  npm ci --include=dev
  if [ "$render_production" = true ]; then
    npm run lint
  fi
  VITE_API_BASE_URL=/api VITE_STUDIO_URL="$STUDIO_ORIGIN" \
    VITE_PUBLIC_SITE_URL="$SITE_ORIGIN" VITE_PORTFOLIO_EDITOR_URL= \
    npm run build -- --base=/portfolio/ --outDir "$scratch/portfolio-dist"
)
printf '{"studioCommit":"%s","backendCommit":"%s","portfolioCommit":"%s"}\n' \
  "$studio_commit" "$backend_commit" "$portfolio_commit" > "$scratch/studio-dist/build-info.json"
# Replace only the two generated directories, after both builds succeed.
mkdir -p "$frontend_dir"
rm -rf -- "$frontend_dir/studio" "$frontend_dir/portfolio"
mv "$scratch/studio-dist" "$frontend_dir/studio"
mv "$scratch/portfolio-dist" "$frontend_dir/portfolio"
