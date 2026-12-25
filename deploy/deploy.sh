#!/usr/bin/env bash
set -euo pipefail
umask 022

hook=/data/hook/miao
app=/srv/miao-publisher
repo=tans/miao
upstream=http://127.0.0.1:17670
service=miao-publisher.service

exec 9>"$hook/deploy.lock"
flock 9
# A push arriving during the deploy can create a fresh pending marker. The
# timer fetches main again after failures or missed webhook deliveries.
from_push=false
if [[ -e "$hook/inbox/pending" ]]; then
  unlink "$hook/inbox/pending"
  from_push=true
fi

build=
switch=
record=
cleanup() {
  if [[ -n "$build" && -d "$build" ]]; then
    find "$build" -depth -delete
  fi
  if [[ -n "$switch" && -d "$switch" ]]; then
    find "$switch" -depth -delete
  fi
  if [[ -n "$record" && -d "$record" ]]; then
    find "$record" -depth -delete
  fi
}
trap cleanup EXIT

download() {
  curl -fsS --connect-timeout 5 --max-time 30 --retry 2 --retry-max-time 60 "$@"
}

main_revision() {
  local reference
  # Avoid a cached ref after a push. The archive itself is immutable by SHA.
  reference=$(download -H 'Accept: application/vnd.github+json' -H 'Cache-Control: no-cache' \
    "https://api.github.com/repos/$repo/git/ref/heads/main?deploy_check=$(date +%s%N)") || return
  node -e '
    const ref = JSON.parse(process.argv[1]);
    const sha = ref.object?.sha;
    if (ref.ref !== "refs/heads/main" || ref.object?.type !== "commit" || !/^[a-f0-9]{40}$/.test(sha ?? "")) process.exit(1);
    console.log(sha);
  ' "$reference"
}

previous=$(readlink "$app/current")
commit=$(main_revision)
if $from_push; then
  for delay in 1 2 4; do
    if [[ "$previous" != "$app/releases/$commit/publisher" ]]; then break; fi
    sleep "$delay"
    commit=$(main_revision)
  done
fi
target=$app/releases/$commit/publisher

healthy() {
  local info
  info=$(curl -fsS --max-time 3 "$upstream/version") &&
    node -e 'const v = JSON.parse(process.argv[1]); process.exit(v.commit === process.argv[2] ? 0 : 1);' "$info" "$commit"
}

if [[ ! -L "$hook/last-good" ]]; then
  ln -s -- "$previous" "$hook/last-good"
fi
last_good=$(readlink "$hook/last-good")
remember() {
  record=$(mktemp -d "$hook/.miao-good.XXXXXX")
  ln -s -- "$target" "$record/last-good"
  mv -Tf -- "$record/last-good" "$hook/last-good"
}

if [[ "$previous" == "$target" ]] && healthy; then
  remember
  printf 'Already serving %s\n' "$commit"
  exit 0
fi

if [[ ! -d "$target" ]]; then
  build=$(mktemp -d "$app/releases/.miao-build.XXXXXX")
  download -o "$build/source.tar.gz" "https://codeload.github.com/$repo/tar.gz/$commit"
  tar -xzf "$build/source.tar.gz" --strip-components=1 -C "$build" "miao-$commit/publisher"
  unlink "$build/source.tar.gz"
  npm ci --prefix "$build/publisher" --omit=dev --ignore-scripts --no-audit --no-fund
  printf '%s\n' "$commit" > "$build/publisher/REVISION"
  chmod 0755 "$build"
  mv -T -- "$build" "$app/releases/$commit"
  build=
fi

switch=$(mktemp -d "$app/.miao-switch.XXXXXX")
activate() {
  ln -s -- "$1" "$switch/current"
  mv -Tf -- "$switch/current" "$app/current"
}

activate "$target"
if systemctl restart "$service"; then
  for attempt in {1..15}; do
    if healthy; then
      remember
      printf 'Deployed %s\n' "$commit"
      exit 0
    fi
    sleep 1
  done
fi

if [[ "$last_good" != "$target" ]]; then
  activate "$last_good"
  systemctl restart "$service"
fi
printf 'Deployment health check failed for %s\n' "$commit" >&2
exit 1
