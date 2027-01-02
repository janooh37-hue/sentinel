#!/usr/bin/env bash
# Run the private repository's CI on this Linux computer (see docs/ci-runner.md).
#   install.sh [count]    build the image, start <count> runners (4), send CI to them
#   install.sh --remove   send CI back to GitHub's machines and remove everything here
# Idempotent; run it again after changing anything in this folder.
set -euo pipefail

repo="janooh37-hue/sentinel"
here="$(cd "$(dirname "$0")" && pwd)"
lib="$HOME/.local/lib/sentinel-ci-runner"
units="$HOME/.config/systemd/user"

stop_runners() {
  systemctl --user stop 'sentinel-ci-runner@*.service'
  rm -f "$units"/default.target.wants/sentinel-ci-runner@*.service
}

if [[ "${1:-}" == --remove ]]; then
  # First, so that no new job waits for a runner that is about to go. If GitHub does not
  # answer or refuses, the script stops here and the runners keep working.
  variables="$(gh variable list --repo "$repo" --json name --jq '.[].name')"
  if grep -qx CI_RUNNER <<<"$variables"; then gh variable delete CI_RUNNER --repo "$repo"; fi
  systemctl --user disable --now sentinel-ci-image.timer 2>/dev/null || true
  stop_runners
  rm -f "$units/sentinel-ci-runner@.service" "$units"/sentinel-ci-image.{service,timer}
  systemctl --user daemon-reload
  gh api "repos/$repo/actions/runners?per_page=100" \
    --jq '.runners[] | select(.name | startswith("sentinel-ci-")) | .id' |
    while read -r id; do gh api -X DELETE "repos/$repo/actions/runners/$id" || true; done
  docker image rm --force sentinel-ci-runner >/dev/null 2>&1 || true
  docker volume rm --force sentinel-ci-cache >/dev/null 2>&1 || true
  rm -rf "$HOME/.local/lib/sentinel-ci-runner"
  echo "removed: CI runs on GitHub's machines again"
  exit 0
fi

count="${1:-4}"
[[ "$count" =~ ^[1-9]$ ]] || { echo "The number of runners must be 1 to 9." >&2; exit 2; }
docker info >/dev/null 2>&1 || { echo "Docker is not running, or $USER may not use it. Fix that first." >&2; exit 1; }
if [[ "$(gh api "repos/$repo" --jq .private)" != true ]]; then
  echo "$repo is still public. Make it private first: on a public repository a stranger's" >&2
  echo "pull request could run on this computer. Nothing was installed." >&2
  exit 1
fi

install -Dm755 "$here/runner.sh" "$lib/runner.sh"
install -m644 "$here/Dockerfile" "$lib/Dockerfile"
mkdir -p "$units"
install -m644 "$here"/systemd/*.service "$here"/systemd/*.timer "$units/"
systemctl --user daemon-reload

echo "Building the runner image. The first time takes several minutes."
"$lib/runner.sh" build

stop_runners
for slot in $(seq "$count"); do systemctl --user enable --now "sentinel-ci-runner@$slot.service"; done
systemctl --user enable --now sentinel-ci-image.timer
loginctl enable-linger "$USER" || echo "After a restart, runners start only when $USER logs in."

echo "Waiting for GitHub to see the runners ..."
for _ in $(seq 24); do
  online="$(gh api "repos/$repo/actions/runners?per_page=100" \
    --jq '[.runners[] | select(.status == "online" and (.name | startswith("sentinel-ci-")))] | length')"
  ((online >= count)) && break
  sleep 5
done
if ((online < count)); then
  echo "Only $online of $count runners are online, so CI_RUNNER was not changed. See:" >&2
  echo "  journalctl --user -u 'sentinel-ci-runner@*' -n 50" >&2
  exit 1
fi
gh variable set CI_RUNNER --repo "$repo" --body sentinel-ci
echo "installed: $count runners online; the next CI run uses this computer"
