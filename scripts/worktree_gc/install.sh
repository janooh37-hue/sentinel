#!/usr/bin/env bash
# Install the worktree manager on dtop: `sentinel-wt` command, hourly cleanup timer,
# webhook listener on 127.0.0.1:3017, Tailscale Funnel path /worktree-gc on :8443, and the
# GitHub `pull_request` webhook. Idempotent; run it again after changing anything here.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
lib="$HOME/.local/lib/sentinel-worktree-gc"
units="$HOME/.config/systemd/user"
secret="$HOME/.config/sentinel-worktree-gc/webhook-secret"
repo="janooh37-hue/sentinel"
port=3017
host="$(tailscale status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')"
url="https://$host:8443/worktree-gc"

install -Dm755 "$here/worktrees.py" "$lib/worktrees.py"
mkdir -p "$HOME/.local/bin" "$units"
ln -sfn "$lib/worktrees.py" "$HOME/.local/bin/sentinel-wt"
install -m644 "$here"/systemd/*.service "$here"/systemd/*.timer "$units/"

if [[ ! -s "$secret" ]]; then
  install -d -m700 "$(dirname "$secret")"
  (umask 077; python3 -c 'import secrets; print(secrets.token_hex(32))' > "$secret")
fi

systemctl --user daemon-reload
systemctl --user enable --now sentinel-worktree-gc.timer
systemctl --user enable sentinel-worktree-gc-webhook.service
systemctl --user restart sentinel-worktree-gc-webhook.service

tailscale funnel --bg --https=8443 --set-path=/worktree-gc "http://127.0.0.1:$port/worktree-gc" >/dev/null

hook_id="$(gh api "repos/$repo/hooks" --jq ".[] | select(.config.url == \"$url\") | .id")"
fields=(-f "config[url]=$url" -f "config[content_type]=json" -f "config[secret]=$(cat "$secret")"
        -f "events[]=pull_request" -F active=true)
if [[ -n "$hook_id" ]]; then
  gh api -X PATCH "repos/$repo/hooks/$hook_id" "${fields[@]}" >/dev/null
else
  gh api -X POST "repos/$repo/hooks" -f name=web "${fields[@]}" >/dev/null
fi
echo "installed: sentinel-wt, timer, webhook $url"
