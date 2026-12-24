---
name: "dev-cycle"
description: "Fix bugs and add features: one feature branch per change, cut from origin/main in its own worktree, previewed on the laptop dev URL, sent to main through its own PR. Use for any fix, feature, or template change."
---

# /dev-cycle

## The rule

One branch owns a change from its first commit to its merge. The branch is cut from `origin/main`, every edit is committed on it, the user tests it on the dev URL, and its PR goes to `main`.

`dev` is a preview, not a place to work: `origin/main` plus merges of the branches under test, rebuilt by a script. Never edit, commit, or cherry-pick in the dev worktree, and never copy commits between `dev` and a feature branch in either direction. Carrying the same change on two branches under different commit ids is what made PRs conflict at merge time.

When the user says "put it on dev", "add this to the worktree too", or "make the worktree match dev", the action is always the same: commit on the feature branch, then `preview` it again.

## Locations

- **Feature worktrees:** on the desktop, `~/Projects/sentinel/.worktrees/<name>` (`ssh dtop`), made and removed by `sentinel-wt` (see "Worktrees on dtop"). See the `dtop-writers` skill for starting agents there.
- **Dev channel:** on the laptop, worktree `C:\Users\GSSG\projects\sentinel\.worktrees\160-laptop-dev`, branch `dev`. Use absolute paths; relative paths from another checkout hit main.
- **Control:** `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\dev-channel.ps1 <verb>` from the dev worktree.

  | Verb | Effect |
  | --- | --- |
  | `status` | Main, previewed branches (and whether each has newer commits), stray work, server health. |
  | `preview <branch>` | Fetch the branch from dtop (`desk`) and `origin`, merge its newest tip onto `origin/main` with the other previewed branches, publish. Run it again after every new commit. |
  | `drop <branch>` | Take a branch off the preview, publish. |
  | `sync` | Rebuild on the latest `origin/main` and the latest of every previewed branch; merged or deleted branches leave the preview. |
  | `publish` / `restart` | Build frontend, migrate, restart / restart only. |

- **Server:** `backend\serve.py` on 127.0.0.1:8765, started elevated by the `GSSG Dev Server` scheduled task in the desktop session; log `.tmp\dev-server.log.err`. Verbs that restart it need an elevated shell (SSH from dtop is one).
- **URL:** `https://gssglt.<your-tailnet>.ts.net/` (tailnet only; the real host is in the gitignored dev `.env`). The user is on the laptop or a phone: never give a `localhost` link.
- **Dev data:** `C:\Users\GSSG\gssg-dev-data` (throwaway snapshot; never production).
- **Production:** GSSGIT, through the `deploy` skill.

## Cycle

1. **Start:** cut the branch from a freshly fetched `origin/main`, never from `dev` or local `main`:
   `ssh dtop 'cd ~/Projects/sentinel && ~/.local/bin/sentinel-wt new <name> -b <branch>'` (add `--no-deps` when the change does not touch the frontend)
2. **Understand:** trace the code; reproduce the bug.
3. **Gate:** ask if a gate fires; otherwise proceed.
4. **Build:** in the feature worktree, own hunks only, one commit per change.
5. **Verify:**
   - Backend: narrowest pytest in the feature worktree.
   - Before submitting a branch, run `venv/bin/python scripts/check_chunk.py` (Windows: `venv/Scripts/python.exe`). For stacked work, run it in **each** chunk with the immediate parent ref as its argument. Stop on failure. This checks changed Python formatting, capability references, timestamp schemas and the Record routing matrix; still run the feature's own tests.
   - Documents: generate → PDF → PNG → inspect the reported defect (laptop; needs Word).
   - Required `AGENTS.md` reviews.
6. **Preview:** `dev-channel.ps1 preview <branch>` on the laptop. It reads the branch straight from dtop, so no push is needed first. Tell the user what to test and give the dev URL.
7. **Fix what testing finds:** in the same feature worktree. Commit, then `preview <branch>` again.
8. **PR (gate):** after the user approves what they saw. From the feature worktree: `git fetch origin && git merge origin/main` if main moved, re-run the checks, run the routing audit below, `git push -u origin <branch>`, `gh pr create --base main`, with the body written from `.github/pull_request_template.md`. The PR contains exactly the commits the user tested.
9. **Merge (gate):** only when the user says so. Require PR Agent 5/5 on the exact head and all specialist reviews complete. The `main` ruleset (`.github/rulesets/main.json`) also requires:
   - the required checks `backend-static`, `frontend-static`, `backend-tests`, `frontend-tests` and `api-contract` are green on the PR's head commit;
   - every review conversation is resolved: fix the finding and push, or resolve the thread to dismiss it;
   - the branch is up to date with `main`: "Update branch" on the PR, or `git merge origin/main` and push. Two PRs that each add a migration cannot both merge on a stale base.

   No approval is needed. Direct pushes, force-pushes and deleting `main` are refused. The admin can bypass the rules, but only through the PR's merge button, never by pushing to `main`: use it when a required check cannot report or in an emergency. The bypass shows on the PR.
10. **After the merge:** `dev-channel.ps1 sync` (the merged branch leaves the preview). The dtop worktree and its local branch go away by themselves (see "Worktrees on dtop"). Deploy only when the user asks.

## Worktrees on dtop

`sentinel-wt` (source `scripts/worktree_gc/`, installed by its `install.sh`) keeps worktrees cheap and cleans them up:

- **`new`** fetches `origin`, then copies `.worktrees/.seed` (a locked checkout of `origin/main`) with btrfs reflinks and installs frontend dependencies from the pnpm store (`--no-deps` skips that). A new worktree holds about 1 MiB of its own data instead of about 77 MiB. The hourly timer keeps the seed on `origin/main`.
- **Cleanup:** a merged or closed PR (GitHub webhook, or the timer's GitHub check) starts a countdown; reopening it, or opening a new PR from the branch, stops it. The worktree is removed once nothing has touched it for 3 days. Its local branch is deleted when `origin/main` contains it and kept otherwise, so a closed PR's commits survive. A worktree stays while it has uncommitted or untracked changes, commits after a merge, a process running inside it (such as a writer in a Rex block), or a `git worktree lock`.
- **`sentinel-wt gc`** shows what is waiting, kept, or due; `mark <branch>` starts the countdown for a branch that never had a PR.

## When branches collide

- **`preview` refuses with conflicts.** dev is left as it was. Either the branch is behind main (`git merge origin/main` in its worktree) or it overlaps another previewed branch: preview them one at a time with `drop`, or merge the first PR and bring main into the second.
- **Two previewed branches each add a migration.** dev gets two Alembic heads and `publish` fails. Preview one at a time. The branch that merges second takes main in and renumbers with the `new-migration` skill.
- **A dropped branch had a migration.** The dev database is now ahead of the code; restore a fresh snapshot (`docs/dev-channel.md`).
- **`status` reports stray commits or edits on dev.** Someone worked there. Cherry-pick each commit into the worktree of the branch it belongs to, or recreate the edit there, and push. Then `git reset --hard origin/main` in the dev worktree and `sync`. The `.githooks/pre-commit` hook blocks plain commits on dev; cherry-picks and edits added while committing a merge get past it, which is why `sync` and `publish` also refuse.
- **New work depends on an unmerged branch.** Cut it from that branch, say so in the PR, and merge `origin/main` in once the first PR lands.

## Routing audit before the PR

Word reaches the server through `ms-word:ofe|u|{GSSG_PUBLIC_BASE_URL}/dav/...`. On the laptop that base URL is the tailnet dev host, set only in the gitignored dev `.env`; production sets its own. Never commit the dev host, change the `public_base_url` default, or alter Word/WebDAV URL building to make dev work.

Read `git diff origin/main...<branch>` and the PR text. Grep added lines for non-placeholder `ts.net`, `127.0.0.1` / `localhost` / `8765` used as a Word/DAV base, and changes to `GSSG_PUBLIC_BASE_URL`, `public_base_url`, `/dav`, or `word_url`.

## Gates (ask)

- Request can't work or breaks something: measure, offer options, recommend one.
- Changes the user's spec.
- Push to `origin`, open or merge a PR, deploy.
- Destructive: delete an unmerged worktree or branch, restore snapshot, `git reset --hard` on dev when `status` shows stray work. Cleanup by `sentinel-wt` after a merge needs no ask.
- User-only: credentials, Tailscale, BitLocker, physical scans.

## Rules

- Dev `.env`: scheduler off, no SMS/WhatsApp/BioTime, no `.email_key`/`.vapid_key`. Never copy dev data or `.env` to the desktop.
- Word COM: one conversion at a time; kill only your WINWORD.
- `.docx`: edit XML; never resave in Word.
- Other sessions' hunks, worktrees and agents: leave alone.
- Always auto-plan. Heavy or parallel work runs on dtop (`dtop-writers`); the laptop keeps the dev channel, Word/document checks and light orchestration.
