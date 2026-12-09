---
name: "dtop-writers"
description: "Run writer agents and heavy test runs on the desktop (dtop) instead of the laptop: one worktree and branch per agent, briefed by file, results reviewed before merging. Use whenever work is split across agents or needs the full test suite."
---

# /dtop-writers

The desktop (`dtop`, Omarchy Linux, 32 GB, 20 cores) runs the agents and the tests. The laptop (`GSSGLT`, 8 GB) runs out of memory with more than one agent, so it keeps to orchestration, the dev channel and Word/document checks. Parallelise freely on dtop: as many writers as the task splits into.

Before a heavy run check `ssh dtop free -g`. If a stray heavy process (ComfyUI, old `omp ps` services) leaves under about 8 GB available, ask the user before stopping it (`omp ps stop <name> --dir <project>` for omp-supervised ones). Leave other worktrees and agents on dtop alone.

## Branches

Every writer gets its own worktree and branch on dtop. Which base depends on the job (see the `dev-cycle` skill for the rule behind this):

- **One writer, one change:** the writer works on the feature branch itself, cut from `origin/main`.
- **Several writers on one change:** cut the feature branch from `origin/main` first, then one sub-branch per writer from the feature branch, with no shared files. Merge finished sub-branches into the feature branch in its worktree on dtop. Only the feature branch is previewed and sent to `main`.

Never base a writer on `dev`, and never merge a writer's branch into `dev` by hand: `dev-channel.ps1 preview <feature-branch>` on the laptop does that.

## Start a writer

1. Worktree: `ssh dtop 'cd ~/Projects/sentinel && ~/.local/bin/sentinel-wt new <name> -b <branch> --base <base>'` where `<base>` is `origin/main` or the feature branch.
2. Create a fresh attempt directory under the worktree's ignored `.tmp/` **on dtop**. Put `brief.md` there with the branch, owned files, exclusions, narrow checks, commit instructions and required final report (SHA, paths, checks, blockers). If delegating subagents, name their independent slices in the brief; the writer remains responsible for the result. Do not reuse an attempt directory or launch a second writer on an occupied branch.
3. Target Rex on **dtop** for the whole attempt. In Bash on the laptop use `rx=(rex -S dtop)` (the configured Rex host label); on dtop use `rx=(rex)`. Verify the endpoint with `"${rx[@]}" whoami --json`, then select the full dtop session ID from `"${rx[@]}" ls --json`. If the host is unavailable, stop instead of launching locally. Set `session` to that ID, `wt` and `attempt` to absolute **dtop** paths, `lane` to a short label, and `model` to an available omp model (cheap for exploration, strong for writing or review).
4. Launch one finite omp worker per worktree. Save its returned block ID with the attempt. The explicit `cd` fails closed if Rex starts in the home directory; the final report only appears after a successful process exit.

```bash
created=$("${rx[@]}" run -s "$session" -c "$wt" --label "$lane" \
  --shell=none --keep-open --focus=false --json -- /bin/bash -c '
    set -eu; umask 077
    cd -- "$1"; test -r "$2/brief.md"
    /usr/bin/omp -p --model "$3" --wait-async "@$2/brief.md" > "$2/report.part"
    test -s "$2/report.part"; mv -- "$2/report.part" "$2/report.md"
  ' writer "$wt" "$attempt" "$model") || exit 1
block=$(jq -er '.block_ids[0]' <<<"$created") || exit 1
```

For interactive follow-ups or a larger swarm, use `rex-agent-lanes` when installed. A launch timeout can mean the block already exists: inspect that session before retrying.

## Collect

- Join each saved block with `"${rx[@]}" wait -s "$session" "$block" --for 30m --json`. On timeout or disconnect, inspect `"${rx[@]}" block call -b "$block" process` and rejoin the same block. Nonzero exit, a partial or missing report, or an unresolved blocker is not ready.
- Read `report.md` on dtop, verify its SHA, diff and checks independently, then merge or preview only within the brief's authority. From the laptop, `git fetch desk` exposes the branch for comparison. For a follow-up, include the verified handoff in a fresh attempt. Optionally show the lane status and outstanding decisions in the lead's bypane.
- After collecting the evidence, close only the owned block with `"${rx[@]}" block close "$block"`. Keep the existing worktree lifecycle: a merged or closed PR starts the three-day countdown; for a sub-branch merged by hand or abandoned without a PR, `ssh dtop ~/.local/bin/sentinel-wt mark <branch>` starts it.

## Tests

- Writers run the narrowest pytest for what they changed.
- Before the PR, run the full suite once on dtop, in the feature worktree, with `-n 6`: `ssh dtop 'cd ~/Projects/sentinel/.worktrees/<name> && ~/Projects/sentinel/venv/bin/python -m pytest -n 6'`.
- Requirements changed: `uv pip install -p ~/Projects/sentinel/venv/bin/python -r requirements.txt pytest-xdist` there first.
