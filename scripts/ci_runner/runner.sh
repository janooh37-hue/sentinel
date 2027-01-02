#!/usr/bin/env bash
# Build the runner image, or take exactly one CI job in a fresh container.
# install.sh copies this beside the Dockerfile; systemd calls it.
set -euo pipefail

repo="janooh37-hue/sentinel"
image="sentinel-ci-runner"
here="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"

build() {
  # The release API needs no login, but gh already has one and a higher rate limit.
  local version="" sha=""
  # shellcheck disable=SC2016 # $v belongs to jq
  read -r version sha < <(gh api repos/actions/runner/releases/latest --jq '
    (.tag_name | ltrimstr("v")) as $v
    | .assets[] | select(.name == "actions-runner-linux-x64-\($v).tar.gz")
    | "\($v) \(.digest | ltrimstr("sha256:"))"') || true
  [[ "$version" =~ ^[0-9.]+$ && "$sha" =~ ^[0-9a-f]{64}$ ]] || { echo "No usable runner release found." >&2; exit 1; }
  docker build --pull --label sentinel-ci=1 --tag "$image" \
    --build-arg "RUNNER_VERSION=$version" --build-arg "RUNNER_SHA256=$sha" "$here"
  docker image prune --force --filter label=sentinel-ci=1 >/dev/null
}

run() {
  local slot="$1" name
  name="sentinel-ci-$slot"
  docker rm --force "$name" >/dev/null 2>&1 || true
  # A stranger can open a pull request on a public repository, and a pull request can
  # change what CI runs. So never offer this computer while the repository is public.
  if [[ "$(gh api "repos/$repo" --jq .private)" != true ]]; then
    echo "$repo is not private (or GitHub did not answer). Not taking jobs." >&2
    sleep 60; exit 1
  fi
  # A just-in-time runner takes one job and is then removed by GitHub. The container
  # gets this single-use configuration and never the gh login.
  ACTIONS_RUNNER_INPUT_JITCONFIG="$(gh api -X POST "repos/$repo/actions/runners/generate-jitconfig" \
    -f "name=$name-$(date +%s)" -F runner_group_id=1 -f 'labels[]=sentinel-ci' -f work_folder=_work \
    --jq .encoded_jit_config)" || { echo "GitHub refused a runner configuration." >&2; sleep 60; exit 1; }
  export ACTIONS_RUNNER_INPUT_JITCONFIG
  # No host folder and no Docker socket: a job cannot see this computer's files or keys.
  # /dev/shm holds the test databases. Docker's own is too small (the backup tests need
  # more than 3 GB free, not used) and cannot run the scripts that some tests write there.
  # pytest counts the host's CPUs unless told.
  exec docker run --rm --init --name "$name" --label sentinel-ci=1 \
    --cpus 4 --memory 6g --memory-swap 6g --pids-limit 4096 \
    --tmpfs /dev/shm:exec,nosuid,nodev,size=8g,mode=1777 \
    --env ACTIONS_RUNNER_INPUT_JITCONFIG --env PYTEST_XDIST_AUTO_NUM_WORKERS=4 \
    --volume sentinel-ci-cache:/home/runner/.cache "$image"
}

case "${1:-}" in
  build) build ;;
  run) run "${2:?slot number}" ;;
  *) echo "usage: runner.sh build | run <slot>" >&2; exit 2 ;;
esac
