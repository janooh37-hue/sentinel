---
name: "deploy"
description: "Deploy GSSG Manager to the production server (GSSGIT) after the user explicitly asks: confirm origin/main is merged and its checks are green, show what will ship, run mng update on the server, and verify health."
---

# /deploy

Production is `GSSGIT`, the Windows server; its checkout is `C:\Users\Admin\sentinel`. Deploy only merged canonical `origin/main`, using `mng update` from an elevated shell. Do not edit the checkout, start a runner, or put a credential that reaches production into GitHub. See [ADR 0011](../../../docs/adr/0011-deploys-stay-manual-no-runner-on-production.md).

Deploy from `dtop` or the laptop (`GSSGLT`): `ssh gssgit` works with a key, and the session is already administrator. Run the steps in order; stop and report on any failure.

## 1. Confirm it is merged and green

Fetch canonical `main` on your workstation and confirm it contains the user's merged change. Identify the one `checks.yml` workflow run for a **push** to `main` at that exact SHA:

```sh
git fetch origin refs/heads/main:refs/remotes/origin/main
sha=$(git rev-parse origin/main)
gh run list --repo janooh37-hue/sentinel --workflow checks.yml \
  --branch main --event push --commit "$sha" \
  --json databaseId,headSha,status,conclusion,url
```

Require `completed` / `success`. Use `gh run view <run-id> --repo janooh37-hue/sentinel` to identify failures. A PR run is not a substitute. The server rechecks the whole canonical push run and the source/result of every context in its committed [main ruleset](../../../.github/rulesets/main.json), including the `backend-tests` rollup, before moving its checkout. `mng-windows` is not a branch-protection context, but on releases where the workflow includes it its failure prevents the push run from succeeding. Older runs do not need a job they did not have.

## 2. Show what will ship

```
ssh gssgit "git -C C:/Users/Admin/sentinel rev-parse HEAD"
git log --oneline <that commit>..origin/main
git diff --stat <that commit>..origin/main -- backend/app/db/migrations frontend backend/templates/vehicle_classes.json requirements.txt
```

Summarize the commits, any candidate schema change, and frontend inputs. An equal `HEAD` is not a running release. Read `mng status -Json`: `release.live_sha` is known only while the healthy SCM-owned listener matches the verified receipt's PID and start time. `last_verified_sha` is history, not a live assertion. No receipt means unknown, including the first run after upgrading from the legacy script.

## 3. Check the server's tree

```
ssh gssgit "git -C C:/Users/Admin/sentinel status --short"
```

Investigate tracked changes; ask before reverting anything. The server refuses dirty tracked paths, non-main or divergent history, a noncanonical origin, and a service registration that does not launch this checkout's venv and `backend\serve.py` from this checkout.

## 4. Deploy

```
ssh gssgit "mng update"
```

The old version serves while the server installs, builds, checks and rehearses the candidate in `.worktrees\mng`. The service stops only for the switch and a pending migration, so choose a quiet minute, longer when a migration ships. `mng` then verifies schema, the fresh service-owned HTTP listener and served assets before writing a verified receipt. If that fails and no migration started, it returns to the previous version by itself: the command still exits non-zero with stage `rolled-back`. After a started migration it leaves the service stopped and prints the options; follow "Recovery after a migration" in [docs/mng.md](../../../docs/mng.md) and let the user choose. Never start the service or restore data by hand.

If approval fails or the selected SHA differs from the preview, report the actual SHA and outcome. Only when the user explicitly asks for a CI exception, use `mng update -Force`; it cannot bypass checkout, service, schema, or readiness checks. On activation failure, report the recorded stage and fix its cause. `mng update` retries even when `HEAD` is already at the target. If `main` advanced, use `mng deploy` to recover the same checked-out SHA: it verifies that `HEAD` is in canonical `main` history and rechecks that SHA's original main-push CI without advancing Git. After a `rolled-back` result the checkout is the previous version again, so retry the new one with `mng update`. If `migrate` failed, treat schema state as unknown: `mng rollback` restores the DB-only checkpoint, and only a person decides to run it. The checkpoint directories do not replace or prune scheduled backups.

`mng update` runs the script of the version that is already installed. The update that first ships the staged switch therefore still stops the service before it installs and builds, and does not go back by itself. Use a maintenance window for that one; the next update uses the new flow without any conversion step. If that one fails, the new `mng` treats the installed version as unverified: fix the cause and run `mng update` until a release is verified.

## 5. Verify

```
ssh gssgit "mng status -Json"
```

Require `release.result = verified`, `release.target_sha` and `release.live_sha` equal the selected SHA, and successful health for the owned listener. If a prior release just restarted independently, expect an unknown live SHA rather than treating checkout as proof. On failure, report the exit/stage and inspect `mng logs -Source stderr -Tail 60`, `mng logs -Source events`, or `mng errors -Since 30m` locally. Do not forward raw logs or private deployment metadata.

## Notes

- On GSSGIT itself, the same steps without `ssh gssgit`: `mng status`, `mng update`.
- `mng update` uses the committed `frontend/src/lib/api.types.ts`. Route or schema changes must have gone through the `sync-api-types` skill before the PR merged.
- Revert code through a PR and `mng update` only when the previous code is compatible with the deployed schema and data. Otherwise stage a separate operator-led recovery, verifying the checkpoint, schema, and durable files before restoring or starting the service.
