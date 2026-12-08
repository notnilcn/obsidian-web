#!/usr/bin/env bash
# Publishes the browser build of obsidian-web to Cloudflare Pages.
#
# Target: https://obsidian-web-app.pages.dev/ — the Pages project
# "obsidian-web-app", production branch "main". It serves the clean "app"
# profile: a visitor gets Obsidian's native vault chooser/creation screen and no
# demo vault is opened or seeded.
#
# The artifact is the same one src/deployments/cloudflare builds for
# obsidian-online.pages.dev (`npm run build` →
# .tmp/deployments/cloudflare/public). This script only owns the upload path for
# the obsidian-web-app host; it does not publish the app/demo deployments on
# obsidian-online.pages.dev (those are `npm run deploy` / `deploy:demo` in
# src/deployments/cloudflare).
#
# vendor/ is generated locally and never committed. On a fresh checkout run:
#   node scripts/update-obsidian-mobile.js
#
# Authentication is per machine: run `wrangler login` once (or export
# CLOUDFLARE_API_TOKEN). This script stops before uploading when wrangler is not
# logged in. The Pages project itself is created on the first run when missing.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: tools/host.sh [OPTIONS]

Builds the client-only app and uploads it to the Cloudflare Pages project
"obsidian-web-app" (https://obsidian-web-app.pages.dev/).

Build and upload:
  --no-build         Upload the artifact already built in
                     .tmp/deployments/cloudflare/public
  --keep             Keep the built artifact afterwards
  --dry-run          Print what would run; build and upload nothing

Checks and auth:
  --check            Only check the live site; nothing is built or uploaded
  --login            Run `wrangler login` before deploying

  -h, --help         Show this help

Environment:
  OW_PAGES_PROJECT   Pages project name (default: obsidian-web-app)
  OW_PAGES_BRANCH    Production branch label (default: main)

Examples:
  tools/host.sh                     # build, upload, and verify
  tools/host.sh --no-build          # re-upload the last build
  tools/host.sh --check             # is the live site serving the app?
  tools/host.sh --login             # authenticate this machine, then upload
EOF
}

say() { printf 'host: %s\n' "$*"; }
die() {
  printf 'host: %s\n' "$*" >&2
  exit 2
}

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$repo"

do_build=1 do_check=0 do_login=0 keep=0 dry_run=0

while (($# > 0)); do
  case "$1" in
    --no-build) do_build=0 ;;
    --check) do_check=1 ;;
    --login) do_login=1 ;;
    --keep) keep=1 ;;
    --dry-run) dry_run=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      die "unknown argument: $1"
      ;;
  esac
  shift
done

cf=$repo/src/deployments/cloudflare
built=$repo/.tmp/deployments/cloudflare/public
build_id_file=$repo/.tmp/host-build-id
project=${OW_PAGES_PROJECT:-obsidian-web-app}
branch=${OW_PAGES_BRANCH:-main}
site_url=https://$project.pages.dev

if [[ ! $project =~ ^[A-Za-z0-9-]+$ ]]; then
  die "project name '$project' may only contain letters, digits and '-'"
fi
if [[ ! $branch =~ ^[A-Za-z0-9._/-]+$ ]]; then
  die "branch '$branch' may only contain letters, digits, '.', '_', '/' and '-'"
fi

need() {
  command -v "$1" >/dev/null || die "$1 is not on PATH${2:+; $2}"
}

run() {
  printf '+ %s\n' "$*"
  ((dry_run)) || "$@"
}

run_in() {
  local dir=$1
  shift
  printf '+ (cd %s && %s)\n' "${dir#"$repo"/}" "$*"
  ((dry_run)) || (cd "$dir" && "$@")
}

# Local wrangler from src/deployments/cloudflare (the version pinned in its
# package-lock.json). npm on Windows also writes a .cmd shim; the install may
# land after the first lookup, so resolve it per call.
wbin() {
  if [[ -x $cf/node_modules/.bin/wrangler ]]; then
    printf '%s\n' "$cf/node_modules/.bin/wrangler"
  else
    printf '%s\n' "$cf/node_modules/.bin/wrangler.cmd"
  fi
}

logged_in() {
  local bin
  bin=$(wbin)
  (cd "$cf" && "$bin" whoami >/dev/null 2>&1)
}

ensure_wrangler() {
  if [[ -e $cf/node_modules/.bin/wrangler || -e $cf/node_modules/.bin/wrangler.cmd ]]; then
    return 0
  fi
  need npm
  say "installing wrangler in src/deployments/cloudflare"
  run_in "$cf" npm install --no-audit --no-fund
}

ensure_login() {
  need node
  ensure_wrangler
  if ((do_login)); then
    say "logging in to Cloudflare"
    (cd "$cf" && "$(wbin)" login)
  fi
  if ! logged_in; then
    die "not logged in to Cloudflare; run 'tools/host.sh --login' (or export CLOUDFLARE_API_TOKEN)"
  fi
}

mobile_scripts() {
  sed -n "/^const MOBILE_SCRIPTS = \[/,/^\];/s/.*'\(\/[^']*\)'.*/\1/p" "$repo/src/client-mobile/boot.js"
}

required_site_assets() {
  local scripts
  scripts=$(mobile_scripts)
  if [[ -z $scripts ]]; then
    die "could not read MOBILE_SCRIPTS from src/client-mobile/boot.js"
  fi
  printf '%s\n' "$scripts"
  printf '%s\n' \
    /obsidian-mobile/native-bridge.js \
    /obsidian-mobile/app.css \
    /worker.js \
    /client-mobile/boot.js
}

ensure_vendor() {
  local assets asset rel
  assets=$(required_site_assets)
  while IFS= read -r asset; do
    case "$asset" in
      /obsidian-mobile/*) rel=${asset#/obsidian-mobile/} ;;
      /worker.js) rel=worker.js ;;
      *) continue ;;
    esac
    if [[ ! -f $repo/vendor/obsidian-mobile/$rel ]]; then
      die "vendor/obsidian-mobile/$rel is missing; run 'node scripts/update-obsidian-mobile.js' first (vendor/ is generated locally, never committed)"
    fi
  done <<<"$assets"
}

# --- build -----------------------------------------------------------------

build_app() {
  need node
  need npm
  # This script always publishes the app profile. Clear an inherited
  # OW_PROFILE (build-assets.sh's profile selector) so a shell that exported
  # e.g. OW_PROFILE=demo cannot silently turn this into a demo build.
  unset OW_PROFILE
  say "building the app profile (src/deployments/cloudflare)"
  run_in "$cf" npm --silent run build
}

require_build() {
  if [[ ! -f $built/index.html ]]; then
    die "${built#"$repo"/}/index.html is missing; run tools/host.sh without --no-build first"
  fi
}

check_artifact() {
  local assets asset rel
  assets=$(required_site_assets)
  while IFS= read -r asset; do
    rel=${asset#/}
    if [[ ! -s $built/$rel ]]; then
      die "${built#"$repo"/}/$rel is missing or empty; run 'node scripts/update-obsidian-mobile.js' and rebuild"
    fi
  done <<<"$assets"
}

# Refuses to upload anything that is not the app (main) profile — the one
# failure mode that otherwise reaches visitors with every build test passing.
guard_artifact() {
  say "checking the artifact is the app profile"
  run bash "$cf/scripts/guard-deploy-target.sh" main "$built"
}

# sw.js carries the build id build-assets.sh stamps into it (the cache-buster
# timestamp). It is used to prove the upload that is live is this build.
read_build_id() {
  local file=$built/sw.js id=
  if [[ -f $file ]]; then
    id=$(sed -n "s/.*const BUILD_ID = '\([^']*\)'.*/\1/p" "$file" | head -n 1)
    if [[ $id == __OW_BUILD__ ]]; then
      id=
    fi
  fi
  [[ -z $id ]] || printf '%s\n' "$id"
  return 0
}

last_build_id() {
  local id
  id=$(read_build_id)
  if [[ -z $id && -f $build_id_file ]]; then
    id=$(<"$build_id_file")
  fi
  [[ -z $id ]] || printf '%s\n' "$id"
  return 0
}

# --- upload ----------------------------------------------------------------

# A Pages project normally already exists; on the very first run it does not,
# and `wrangler pages deploy` would fail (or prompt). Create it up front so the
# first `tools/host.sh` works end to end.
project_exists() {
  local bin out
  bin=$(wbin)
  if ! out=$(cd "$cf" && "$bin" pages project list 2>/dev/null); then
    return 2
  fi
  printf '%s\n' "$out" | grep -Eq "(^|[^[:alnum:]-])${project}([^[:alnum:]-]|$)"
}

ensure_project() {
  local rc=0
  project_exists || rc=$?
  if ((rc == 0)); then
    return 0
  fi
  if ((rc != 1)); then
    die "could not list Cloudflare Pages projects; check the login and account (CLOUDFLARE_ACCOUNT_ID)"
  fi
  say "creating the Cloudflare Pages project '$project'"
  (cd "$cf" && "$(wbin)" pages project create "$project" --production-branch="$branch") ||
    die "could not create the Pages project '$project'; create it once in the Cloudflare dashboard, then re-run"
}

deploy_pages() {
  run_in "$cf" "$(wbin)" pages deploy ../../../.tmp/deployments/cloudflare/public \
    --project-name="$project" --branch="$branch" --commit-dirty=true
}

# --- verify ----------------------------------------------------------------

# Pages propagates a new deployment within seconds; poll rather than checking
# once and racing the upload.
wait_build() {
  local url=$1 want=$2 n=0
  while ((n < 20)); do
    if curl -fsS --max-time 30 "$url" 2>/dev/null | grep -qF -- "$want"; then
      return 0
    fi
    sleep 2
    n=$((n + 1))
  done
  return 1
}

status() { curl -sS -o /dev/null -w '%{http_code}' --max-time 30 "$1" 2>/dev/null || true; }

# Prints one line per check; returns non-zero when anything failed.
check_site() {
  local want=$1 problems=0 code body
  local assets asset url probe ct ct_lc checked=0 asset_failures=0
  if [[ -n $want ]] && wait_build "$site_url/sw.js?b=$want" "$want"; then
    say "ok: $site_url serves build $want"
  elif [[ -n $want ]]; then
    say "FAIL: $site_url/sw.js does not serve build $want"
    problems=$((problems + 1))
  fi

  code=$(status "$site_url/")
  if [[ $code != 200 ]]; then
    say "FAIL: $site_url does not answer 200 (HTTP ${code:-none})"
    problems=$((problems + 1))
  fi

  body=$(curl -fsS --max-time 30 "$site_url/" 2>/dev/null || true)
  if [[ $code == 200 ]] &&
    grep -qF 'window.__owConfigInjected' <<<"$body" &&
    ! grep -qF '"demoVault":{"enabled":true' <<<"$body" &&
    ! grep -qF '"defaultRepo":{"enabled":true' <<<"$body"; then
    say "ok: $site_url serves the app profile"
  else
    say "FAIL: $site_url is not serving the app profile (HTTP ${code:-none})"
    problems=$((problems + 1))
  fi

  assets=$(required_site_assets)
  while IFS= read -r asset; do
    [[ -n $asset ]] || continue
    checked=$((checked + 1))
    url=$site_url$asset${want:+?b=$want}
    probe=$(curl -sS -I -o /dev/null -w '%{http_code}\t%{content_type}' --max-time 30 "$url" 2>/dev/null || true)
    probe=${probe//$'\r'/}
    IFS=$'\t' read -r code ct <<<"$probe"
    ct_lc=$(printf '%s' "$ct" | tr '[:upper:]' '[:lower:]')
    if [[ $code != 200 ]] ||
       { [[ $asset == *.js ]] && [[ $ct_lc != *javascript* ]]; } ||
       { [[ $asset == *.css ]] && [[ $ct_lc != *text/css* ]]; }; then
      say "FAIL: $site_url$asset returned HTTP ${code:-none} with Content-Type '${ct:-none}'"
      problems=$((problems + 1))
      asset_failures=$((asset_failures + 1))
    fi
  done <<<"$assets"
  if ((asset_failures == 0)); then
    say "ok: $site_url serves all $checked boot assets with valid MIME types"
  fi
  return $((problems > 0))
}

# --- main ------------------------------------------------------------------

if ((do_check)); then
  need curl
  rc=0
  check_site "$(last_build_id)" || rc=$?
  exit "$rc"
fi

if ((dry_run)); then
  if ((do_build)); then
    printf '+ (cd src/deployments/cloudflare && npm --silent run build)\n'
  else
    say "would reuse the artifact in ${built#"$repo"/}"
  fi
  printf '+ (cd src/deployments/cloudflare && wrangler pages deploy ../../../.tmp/deployments/cloudflare/public --project-name=%s --branch=%s --commit-dirty=true)\n' "$project" "$branch"
  say "would create the Pages project '$project' first if it does not exist"
  say "would verify $site_url serves the uploaded build"
  say "dry run: nothing was built, uploaded, or checked"
  exit 0
fi

if ((do_build == 0)); then
  require_build
fi
ensure_login
need curl

if ((do_build)); then
  ensure_vendor
  build_app
else
  say "reusing the artifact in ${built#"$repo"/}"
fi

check_artifact
guard_artifact

build_id=$(read_build_id)
if [[ -z $build_id ]]; then
  die "could not read BUILD_ID from ${built#"$repo"/}/sw.js; the artifact looks incomplete"
fi
printf '%s\n' "$build_id" >"$build_id_file"
say "build: $build_id"

ensure_project

say "uploading to $site_url"
if ! deploy_pages; then
  say "upload failed; kept ${built#"$repo"/} for inspection"
  exit 1
fi

if ! check_site "$build_id"; then
  say "the upload finished but the live checks failed; kept ${built#"$repo"/}"
  exit 1
fi

if ((keep == 0)); then
  rm -rf -- "$built"
fi
say "done: build $build_id is live on $site_url"
