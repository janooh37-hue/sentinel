# Laptop dev channel (GSSGLT)

One feature worktree at a time uses the shared, throwaway `C:\Users\GSSG\gssg-dev-data` snapshot. Never run this on GSSGIT or point `GSSG_DATA_DIR` at production. See [ADR 0004](adr/0004-dev-channel-on-laptop-with-production-snapshot.md).

## Daily channel

The worktree `.worktrees\160-laptop-dev` holds branch `dev`. It is a preview, never a place to work: `origin/main` plus one merge commit per feature branch under test. Each rebuild resets it to `origin/main` and merges those branches again, so nothing is committed on it and it is never pushed or promoted. A feature branch reaches `main` through its own PR (see `.agents/skills/dev-cycle/SKILL.md`). `scripts\dev-channel.ps1` drives it:

| Verb | Effect |
| --- | --- |
| `open` (default) | Sync if behind and clean, start the server if down, launch the agent (`-Agent omp`, `claude`, or `codex`) in the worktree. |
| `preview <branch>` | Fetch the branch from dtop (remote `desk`) and `origin`, add it to the preview, rebuild and publish. Run again to pick up new commits. Refuses, leaving `dev` unchanged, if the branch does not merge cleanly. |
| `drop <branch>` | Take a branch off the preview, rebuild and publish. |
| `sync` | Rebuild on the latest `origin/main` and the latest tip of every previewed branch; branches already in main or deleted leave the preview. Reinstalls deps if `requirements.txt`/lockfile changed; rebuilds the frontend if `frontend/` changed; `alembic upgrade head`; restart. |
| `publish` | Build the frontend, migrate, restart. |
| `restart` / `status` | Restart the detached `backend\serve.py` on 8765 / show main, the previewed branches, stray work and server health. |

`preview`, `drop` and `sync` take `-NoPublish` to rebuild the branch without building or restarting; changed dependencies are still installed. The script records the steps a rebuild still owes (dependency install, frontend build, migrate and restart) in git config (`devchannel.pending`) and clears each only when it succeeds, so the next `preview`, `drop`, `sync` or `publish` finishes what `-NoPublish` deferred or a failure cut short. The preview list is kept in git config (`git config --get-all devchannel.preview`).

Rebuilds and `publish` refuse when `dev` holds commits of its own (including a merge committed with edits beyond the automatic merge of its parents) or the worktree has uncommitted edits, because that work is on no feature branch and would be lost or left out of the PR. The committed `.githooks/pre-commit` hook also rejects plain commits on `dev`; the script enables it for this clone (`core.hooksPath`).

The server log is `.tmp\dev-server.log.err`. The `tailscale serve` proxy below should point at `http://127.0.0.1:8765`.

The script starts the server through the `GSSG Dev Server` scheduled task: hidden, elevated, in the signed-in user's desktop session, so it runs only while that user is signed in. The task may start on battery power and runs at normal priority; Task Scheduler's defaults would leave an unplugged laptop without a server after a restart, and run the server and the Edge it prints with below normal CPU, I/O and memory priority. Started directly from an SSH shell it would run in session 0, where Word's `Documents.Open` returns nothing and every generated document (warning, violation, book) is saved without its PDF. Elevated because SSH and admin shells write the dev data as `BUILTIN\Administrators`, which a limited token cannot open. Headless Edge launched from an elevated desktop process relaunches itself de-elevated and prints nothing; `sheet_pdf_service` passes `--do-not-de-elevate` for that.

Because the server runs elevated, every verb that restarts it (`restart`, `publish`, and `preview`, `drop`, `sync` or `open` when they publish) needs an elevated shell: SSH from dtop, or an admin PowerShell. While the server is up, a normal shell is refused before the frontend build and the migration. `status` works from a normal shell, and so does starting a stopped server once the task is registered. If the server does not come up and `.tmp\dev-server.log.err` is missing, the task never ran: usually nobody is signed in on the laptop.

## Template changes

Dev publication and the required `backend-static` check compare `backend/templates/` with the template lock. Fetch `origin/main` and bring the feature branch up to date. Inspect a filled copy in Word or Excel, including continuation pages. From the worktree root, run `python scripts/check_templates.py --record "backend/templates/filename.docx"` with the actual file name. List every reviewed path, including both names for a rename. Commit `scripts/templates.lock.json` with the files.

Repeat the same command for corrections on the PR. Recording compares the final file to `origin/main`, not to an earlier draft. To check the proposed merge locally, run `python scripts/check_templates.py --base origin/main`. Without arguments the check looks for changes against `HEAD`. `backend/templates/gssg/` holds the GSSG masters for employees whose number starts with `G`, with the same file names and tokens as the PROTECT masters beside them. A change to a form's fields belongs in both files; wording belongs in both unless the two companies differ. Never record an incidental Word save. Saved General Book library files under the data directory are separate from these shipped templates.

Start an edit from the current master. The lock keeps previous Word and Excel versions as well as the current one. A retired file cannot be approved again with `--record`, even under a different name. To restore part of an old layout, apply that change to the current master and review the new printout.

## Restore a backup

1. On GSSGLT, confirm **C:** is protected with BitLocker in an **elevated** PowerShell window: `manage-bde -status C:`. Require `Protection Status: Protection On` and `Percentage Encrypted: 100.0%`. Stop if this cannot be confirmed. Do not transfer HR data before this check.
2. Copy a completed `gssg-backup-YYYYMMDD-HHMMSS` directory made by `app.services.backup_service` from GSSGIT to GSSGLT using a protected channel. Never copy the live `gssg.db`, its WAL sidecars, the production `.env`, `.email_key`, or `.vapid_key`. The backup contains a consistent SQLite snapshot and the record file trees. A nightly copy from `data\backups\nightly` holds the database alone.
3. Stop the dev backend. For a refresh, first move aside or remove the *old dev data directory* after checking its path; a changed branch may have advanced its Alembic revision. The command below refuses to overwrite any existing directory, including an empty one. In PowerShell on GSSGLT (replace only `$backup` with the actual copied backup path):

   ```powershell
   $backup = 'C:\path\to\gssg-backup-YYYYMMDD-HHMMSS'
   $devData = 'C:\Users\GSSG\gssg-dev-data'
   if (!(Test-Path -LiteralPath (Join-Path $backup 'gssg.db') -PathType Leaf)) { throw 'Backup is missing gssg.db' }
   if (Test-Path -LiteralPath $devData) { throw "Destination already exists: $devData" }
   New-Item -ItemType Directory -Path $devData -ErrorAction Stop | Out-Null
   try {
       Copy-Item -LiteralPath (Join-Path $backup 'gssg.db') -Destination $devData -ErrorAction Stop
       foreach ($name in 'vault', 'book_attachments', 'ledger_attachments', 'signatures', 'output', 'leave_certificates', 'training_certificates',
                         'book_packages', 'signature_artifacts', 'book_templates', 'vehicle_files', 'vehicle_photos',
                         'armory_files', 'permit_documents', 'approval_signatures', 'store_files', 'editing') {
           $source = Join-Path $backup $name
           if (Test-Path -LiteralPath $source -PathType Container) {
               Copy-Item -LiteralPath $source -Destination $devData -Recurse -ErrorAction Stop
           }
       }
   } catch {
       Write-Error "Incomplete restore at $devData; remove it before retrying. $_"
       throw
   }
   ```

   This allowlist excludes keys, logs, backups, and cache even if present in the source. Verify `gssg.db` and the expected file folders under `$devData` before starting. Keep the source backup until validation is complete.
   `scan_inbox` is a pending intake queue, not a durable record tree. After recovery, re-intake anything not yet filed in a record.
   Keep the folder list in sync with `backend/app/services/backup_service.py`'s `_FILE_SUBDIRS`; a missing record tree makes a snapshot incomplete.

## Start a worktree

1. In the feature worktree, copy `.env.dev.example` to `.env`. Verify that `GSSG_DATA_DIR` points to the shared dev directory, `GSSG_DISABLE_SCHEDULER=1`, and there are **no** sender or BioTime environment variables inherited from the shell. Never copy secrets from production. Install Python dependencies into the worktree's `venv` and `pnpm -C frontend install` if needed.
   To test a scheduled feature briefly, set `GSSG_DISABLE_SCHEDULER=0` in the dev `.env`, restart uvicorn, then restore `1` and restart immediately afterward. Never enable senders or copy keys for this test.
2. Run `venv\Scripts\python.exe -m alembic upgrade head` in the worktree, then note the revision (`venv\Scripts\python.exe -m alembic current`). If switching back to a branch with an older revision, restore the snapshot again; do not downgrade production-shaped data to switch branches.
3. Start uvicorn on loopback: `venv\Scripts\python.exe -m uvicorn app.main:create_app --factory --reload --host 127.0.0.1 --port 8765 --app-dir backend`. In a second worktree terminal set `$env:__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS = 'gssglt.<your-tailnet>.ts.net'` (use the exact DNS name from `tailscale status --json`; omit the trailing dot), then run `pnpm -C frontend dev --host 127.0.0.1`. Check `http://127.0.0.1:8765/api/v1/system/health` returns HTTP 200 and `status: ok`. The Vite frontend is at `http://127.0.0.1:5173`; its `/api` requests proxy to 8765. Stop any other worktree's dev processes before switching.
4. For a production-like UI check use `.\scripts\mng.ps1 build` in the worktree, then stop Vite and serve the built app via `venv\Scripts\python.exe backend\serve.py` on loopback instead.

## Tailnet-only HTTPS

On GSSGLT, with the backend and Vite running, run `tailscale serve --bg --https=443 http://127.0.0.1:5173`. Check `tailscale serve status` shows **Serve**, not Funnel, and no public URL. From another tailnet device open the HTTPS URL reported there, log in with an authorized dev account, and inspect the browser's Application > Service Workers panel to verify `/sw.js` is registered with scope `/` (HTTPS is required). A login check is not complete just because the page loads. Stop exposure with `tailscale serve --https=443 off` when done. The dev channel is reachable only while the laptop is awake; never use `tailscale funnel`.

## Promotion and rollback rehearsal

Before a real release, rehearse in a disposable worktree/branch: merge the feature branch into a temporary branch based on `main`, build and exercise the changed behavior against **dev data only**; record the Alembic revision before and after. Revert the merge in that temporary branch (or revert the feature commit), restore a fresh dev snapshot if migrations moved ahead, build and check health again. Do not run `mng update` on GSSGIT as a dry run. A real promotion is admin-only: merge to `main`, push `origin/main`, then `scripts\mng.ps1 update` on GSSGIT outside working hours. Real rollback is a revert on `main`, push, then `update`; record the applied revision for each release. The pre-migration backup from `mng.ps1` is the last resort.
