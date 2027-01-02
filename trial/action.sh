# usage: act <dir> KEY=VAL...   run a JS action the way the runner does
act() { local d=$1; shift; local e=(); for kv in "$@"; do e+=("INPUT_$kv"); done
  : > /tmp/p; : > /tmp/e; : > /tmp/o; : > /tmp/s; : > /tmp/ss
  env "${e[@]}" GITHUB_PATH=/tmp/p GITHUB_ENV=/tmp/e GITHUB_OUTPUT=/tmp/o GITHUB_STATE=/tmp/s GITHUB_STEP_SUMMARY=/tmp/ss RUNNER_TEMP=/tmp/rt RUNNER_ENVIRONMENT=self-hosted RUNNER_OS=Linux RUNNER_ARCH=X64 GITHUB_WORKSPACE=$PWD GITHUB_SERVER_URL=https://github.com GITHUB_API_URL=https://api.github.com \
    "$HOME/actions-runner/externals/node24/bin/node" "$d"
  while read -r l; do [ -n "$l" ] && export PATH="$l:$PATH"; done < /tmp/p
  python3 - <<'P' > /tmp/exp
import re,shlex
t=open('/tmp/e').read()
for m in re.finditer(r'^([^\n=<]+)<<(\S+)\n(.*?)\n\2$|^([^\n=<]+)=(.*)$',t,re.S|re.M):
    k,v=(m[1],m[3]) if m[1] else (m[4],m[5]); print(f'export {k}={shlex.quote(v)}')
P
  . /tmp/exp; }
