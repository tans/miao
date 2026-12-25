#!/usr/bin/env bash
set -euo pipefail
umask 022

hook=/data/hook/miao
app=/srv/miao-publisher
repository=https://github.com/tans/miao.git
upstream=http://127.0.0.1:17670
service=miao-publisher.service

exec 9>"$hook/deploy.lock"
flock 9
# A push arriving during the deploy can create a fresh pending marker. The
# timer fetches main again after failures or missed webhook deliveries.
if [[ -e "$hook/inbox/pending" ]]; then
  unlink "$hook/inbox/pending"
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

mirror=$hook/main.git
if [[ ! -d "$mirror/objects" ]]; then
  git init --bare --quiet "$mirror"
fi
git --git-dir="$mirror" fetch --no-tags --depth=1 "$repository" '+refs/heads/main:refs/heads/main'
commit=$(git --git-dir="$mirror" rev-parse --verify 'refs/heads/main^{commit}')
target=$app/releases/$commit/publisher

healthy() {
  local info
  info=$(curl -fsS --max-time 3 "$upstream/version") &&
    node -e 'const v = JSON.parse(process.argv[1]); process.exit(v.commit === process.argv[2] ? 0 : 1);' "$info" "$commit"
}

previous=$(readlink "$app/current")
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
  git --git-dir="$mirror" archive "$commit" publisher | tar -xf - -C "$build"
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
