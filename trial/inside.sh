#!/bin/bash
set -euo pipefail
. /src/trial/action.sh
mkdir -p /tmp/rt ~/w; cd ~/w
git config --global --add safe.directory '*'
git -c advice.detachedHead=false clone -q --no-hardlinks /src repo; cd repo
for r in setup-python@v5 setup-node@v4; do git -c advice.detachedHead=false clone -q --depth 1 -b ${r#*@} https://github.com/actions/${r%@*} /tmp/${r%@*}; done
git -c advice.detachedHead=false clone -q --depth 1 -b v4 https://github.com/pnpm/action-setup /tmp/pnpm
git -c advice.detachedHead=false clone -q -b v10.4.2 --depth 1 https://github.com/astral-sh/setup-uv /tmp/uv
bad=0; T() { local s=$SECONDS r=0; "$@" || { r=$?; bad=1; }; echo "::notice::$KIND $1 ${2:-} ${3:-} ${4:-} rc=$r took $((SECONDS-s))s"; }
py() { act /tmp/setup-python/dist/setup/index.js PYTHON-VERSION=3.12 CHECK-LATEST=false UPDATE-ENVIRONMENT=true ALLOW-PRERELEASES=false FREETHREADED=false TOKEN=; which python; python -V
  act "$(ls /tmp/uv/dist/setup/index.*js)" VERSION=0.12.21 NO-PROJECT=false WORKING-DIRECTORY="$PWD" REQUIRE-CHECKSUMS=false DOWNLOAD-FROM-ASTRAL-MIRROR=true ENABLE-CACHE=false GITHUB-TOKEN="$GH" RESOLUTION-STRATEGY=highest ACTIVATE-ENVIRONMENT=false ADD-PROBLEM-MATCHERS=false PRUNE-CACHE=true IGNORE-NOTHING-TO-CACHE=false IGNORE-EMPTY-WORKDIR=false CACHE-PYTHON=false SAVE-CACHE=false RESTORE-CACHE=false QUIET=false
  T uv pip install --system --compile-bytecode -r requirements.txt; }
js() { act "$(ls /tmp/pnpm/dist/index.*js)" PACKAGE_JSON_FILE=frontend/package.json DEST=~/setup-pnpm RUN_INSTALL=null STANDALONE=false CACHE=false CACHE_DEPENDENCY_PATH=pnpm-lock.yaml
  act /tmp/setup-node/dist/setup/index.js NODE-VERSION=24 CHECK-LATEST=false CACHE= TOKEN= ALWAYS-AUTH=false; which node; node -v; pnpm -v; pnpm store path
  (cd frontend; T pnpm install --frozen-lockfile); }
case $KIND in
 python) py; python -m compileall -q -j 0 backend/app
   export GSSG_DATA_DIR=/dev/shm/gssg-data
   for s in $SHARDS; do T pytest -q -n auto --dist worksteal --basetemp=/dev/shm/pytest --shard=$s/8; df -h /dev/shm | tail -1; done; test ! -e data ;;
 vitest) js; cd frontend; for s in $SHARDS; do T pnpm test --shard=$s/5 --maxWorkers=4; done ;;
 static) js; cd frontend; T pnpm exec tsc -b --noEmit; T pnpm run lint --concurrency auto; T pnpm exec vite build; pnpm run gen:api; cd ..; py; T mypy;
   GSSG_DATA_DIR=/tmp/rt/d python -X utf8 scripts/dump_openapi.py; git diff --exit-code ;;
 e2e) py; js; cd frontend; T pnpm exec playwright install --with-deps --only-shell chromium webkit; E2E_REAL_API=1 T pnpm exec playwright test ;;
esac
cat /sys/fs/cgroup/memory.peak | awk '{print "::notice::'$KIND' peak memory MB " $1/1048576}'
cat /sys/fs/cgroup/memory.events
du -sh ~/.cache/* || true
exit $bad
