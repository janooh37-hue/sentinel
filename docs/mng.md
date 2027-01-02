# Inspecting Sentinel with `mng`

From the service checkout, use `mng` if installed as a shortcut, or run `.\scripts\mng.ps1` from PowerShell. The examples below use the shortcut.

```powershell
mng status
mng status -Json
mng doctor
mng doctor -Json
mng health -Json
mng warnings -Since 30m -Tail 40
mng errors -Follow
mng logs -Stderr -Tail 40
mng logs -Source stdout -Tail 20
mng logs -Source events -Level WARNING -Since 2h -Tail 20
```

## Interpreting status

`status` puts application uptime, listener RAM (working set and private bytes), host uptime, free/total physical RAM, and available system commit on separate lines. Durations use days/hours/minutes/seconds; memory uses MiB. App uptime comes from the health response, not the NSSM wrapper or Windows boot time. Listener RAM belongs only to the displayed listener PID; check `service-owned` before attributing it to Sentinel. It excludes Word and other child processes. Missing measurements remain `unknown`, never zero. Host telemetry is optional and does not change readiness or trigger a build-memory warning.

| Banner | Meaning |
| --- | --- |
| `READY` | Loopback health passed, the running Windows service owns the listener, the live release matches its verification record, and this snapshot found no condition to mark degraded. |
| `DEGRADED` | Loopback is healthy, but ownership, deployment evidence, log access, or recent warnings/errors need attention. Read the reasons and `Next` line. |
| `DOWN` | The local health endpoint could not be reached, returned an HTTP error, or did not return the expected payload. Check stderr for startup failures and `mng logs -Source events` for service events. |
| `UNKNOWN` | The port is invalid or Windows SCM/listener ownership cannot be established. On non-Windows, status still attempts loopback health and reads local logs. |

Windows service state and exit codes are not HTTP readiness. `Listener` describes the process bound to the loopback probe's port, not every Python process. `Checkout` is local Git HEAD, not what's serving. `Live release` is shown only when the current, healthy service-owned listener's PID **and** creation time match the last verification record in `data/mng-deploy.json`. An ordinary service restart can make the live SHA unknown while retaining the historical `Last verified` SHA. `Deploy` describes the most recent attempt, not necessarily the running release. If verification is missing, compare checkout, deploy stage, and last verified SHA before following the deployment runbook; do not treat a healthy HTTP response or the checkout SHA as deploy evidence.

`App issues` counts valid app `WARNING` records and `ERROR`/`CRITICAL` records seen in the last 30 minutes; it does not count the copy in service stderr or include message text. Status samples at most 256 KiB across current and rotated application logs. A capped, missing, or unreadable sample is not proof of no issues. Investigate recurring warnings and unexpected errors before clearing an incident.

## Diagnosing with doctor

`mng doctor` (`mng docter` also works) checks six local concerns: configuration, Windows service state, listener ownership, loopback health, release evidence, and recent application logs. Each row is `PASS`, `WARN`, `FAIL`, or `UNKNOWN`; findings include a safe next step. It uses the same bounded health, ownership, receipt, and log readers as status, without dumping environment values or log messages.

Exit codes: **0** = every check passed; **1** = an observed failure; **2** = warnings or incomplete evidence without an observed failure. Historical app warnings/errors are warnings, not proof the app is down. A capped log sample cannot give an all-clear. Unknown ownership remains unknown even if HTTP succeeds. A missing/stale receipt is not proof that the running app is the checkout.

For a release warning, compare the checkout, live SHA and receipt with `mng status -Json`; see the [deployment runbook](../.agents/skills/deploy/SKILL.md) before recovery. An unreadable or invalid receipt is `UNKNOWN`. Do not use the overall doctor exit code as a deploy gate: a healthy, verified service can still have incomplete log coverage.

`-Json` writes one object with `schema_version: 1`, `status`, `exit_code`, `service`, `health_url`, and `checks` (stable `id`, `state`, `detail`, and nullable `next_command`). Doctor is diagnostic only: no elevation, repairs, service control, Git fetches, builds, migrations, database access, Word automation, external requests, or changes to release metadata. It does not certify authenticated workflows or the public HTTPS route.

## How an update switches versions

The service always runs `venv` and `backend\serve.py` from the main checkout. `mng update` prepares the next version beside it, in `.worktrees\mng` (ignored by Git, on the same volume):

| Part | Prepared in | Switched by |
| --- | --- | --- |
| Code | `next`, a Git worktree at the approved SHA | fast-forward of the main checkout |
| Python packages | `venv-next`, a copy of `venv` that gets the new requirements | two directory renames; the old one stays as `venv-previous` |
| `node_modules`, frontend build | `next\frontend` | copy of the build into `backend\app\static`, `index.html` last; the old files stay in `static-previous` |

While the old version serves, `mng` installs, builds, imports the new app with the service's `.env` and empty data, writes a checked database copy to `data\backups\pre-switch` (the newest three stay) and rehearses pending migrations on a temporary copy. A failure in any of these steps leaves the service running. The build needs about 1,800 MB of free commit memory next to the running app. If there is less, `mng` refuses and the old version stays up.

Then the service stops for the switch, a final database checkpoint if a migration is pending, the migration, and the start. `mng` prints how long the service was unavailable. From the stop until the release is verified or the previous version is back, the Windows start type is `Manual`, so a reboot cannot start half-switched files or an unverified schema. `mng` then sets it to `Automatic` again.

| What happened | What `mng` does |
| --- | --- |
| Preparation failed | Nothing stopped. The receipt says `failed` with the stage. Fix the cause and rerun. |
| The switch or the health check failed, no migration started | Returns to the previous version by itself. The receipt says `failed`, stage `rolled-back`; `live_sha` is the previous release if that one was verified. |
| A migration started and something failed after that | Stops the service and prints the options below. |
| The run was interrupted (power, closed session) | Rerun the same command. Before a migration it restores the previous version, starts it and begins again. |

A console script such as `venv\Scripts\pip.exe` can point to `venv-next` after an update. Use `venv\Scripts\python.exe -m pip`.

### Recovery after a migration

The service is stopped. The receipt (`data\mng-deploy.json`) names the database copy from just before the migration, in `data\backups\deploy-checkpoints`. Read the reported stage and `mng logs -Source stderr -Tail 60` first, then choose one:

1. **Stage `migrate` or `schema-proof`**: the migration did not finish. Check that no `python.exe` still runs Alembic, then run `mng rollback`. No version ran on the unfinished schema, so nothing entered by users is lost.
2. **The migration finished but the new version is unhealthy, and a fix can wait a few minutes**: merge the fix and run `mng update`, or run `mng deploy` to retry the same version. Starting either one gives up option 3.
3. **Go back**: run `mng rollback`. It restores the database copy and the previous version, then starts it. It keeps a copy of the migrated database in `data\backups\failed-migration-<time>`. If the rollback itself is interrupted, run `mng rollback` again. Entries saved while the new version was running exist only there. Files that users uploaded are not changed.

`mng rollback` works only after an unverified deployment, and goes back one deployment. If the version before that was itself never verified, `mng` does not start it: the service stays stopped until a fix from `mng update` is verified. To undo a verified release, revert it through a PR.

## The employee page

Employees use a separate program on its own address, `https://helpdesk.gssg.app`. It is the Windows service `GSSGPortal` (`backend\serve_portal.py`, `127.0.0.1:8767`) on the same venv, code and database as the staff app. `mng` stops it before the staff app, and starts it only once the staff release is verified, in every `stop`, `start`, `restart`, `update` and `rollback`. If only the employee page fails to start, `mng` prints a warning and keeps the staff release. The page runs as its own restricted account, `NT SERVICE\GSSGPortal`: it reads the checkout, and writes only the database, `data\portal_files`, `data\logs` and new files directly in `data`. It cannot read the mailbox key or change the `mng` records. `mng status` and `mng warnings` cover only the staff app: for the page use `Get-Service GSSGPortal` and `mng logs -Source portal`. The staff app does report the WhatsApp number that sends the codes when it goes down.

To open it on a server, once, from an elevated PowerShell in the checkout:

1. Add `GSSG_PORTAL_HOST=helpdesk.gssg.app` to `.env` and run `mng restart`.
2. Run `.\scripts\install-portal-service.ps1`. It works only from the staff service's own checkout with the standard `data` folder, and copies that service's environment settings. Run it again after changing them, or to repair an interrupted install. It needs a verified staff release, and keeps the page disabled until the account and its rights are ready.
3. Create the address: `cloudflared tunnel route dns gssg helpdesk.gssg.app`.
4. Run `Restart-Service Cloudflared`, which reads the route in `deploy\cloudflared\config.yml`. `gssg.app` is unreachable from outside the office for a few seconds.

To close it, run `Set-Service GSSGPortal -StartupType Disabled; Stop-Service GSSGPortal`. `mng` leaves a disabled page closed. Visitors then see a Cloudflare error.

Sign-in codes leave through the office's WhatsApp number unless `GSSG_OPENWA_PORTAL_SESSION` names a second one: see [A second number for the employee page](../deploy/openwa/README.md#a-second-number-for-the-employee-page).

## Logs and configuration

The default source is the UTF-8 JSON-lines application log (`gssg.log`, including up to five numbered rotations), under `GSSG_DATA_DIR\logs` or the checkout's `data\logs`. Use `-Level` as a minimum severity (`DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL`); `mng warnings` and `mng errors` select warning-or-higher and error-or-higher app records. `-Since` accepts an offset-bearing ISO timestamp or durations such as `30m`, `2h`, or `1d`. Filters apply before `-Tail`. A log tail reads at most 512 KiB of history; older matches can exist beyond that sample. `-Follow` emits new complete lines, including after rotation, and warns if its trailing read budget skips a rotation backlog. Use `-Tail 0 -Follow` to skip history and Ctrl+C to stop.

`-Source stdout`, `-Source stderr`, `-Source portal` (the employee page), and legacy `-Stderr` show raw service redirection without time/severity filters. They can contain startup output missing from the app log and may also echo app messages. `-Source events` shows recent Windows Service Control Manager/NSSM events for this service (last 24 hours unless overridden); it is a bounded snapshot, not a stream. Logs and event messages are for operators; review them before sharing.

When readable, the CLI uses the Windows NSSM registration for the service environment, working directory, and stdout/stderr paths. Without that registration it reads `GSSG_PORT` and `GSSG_DATA_DIR` from the shell, then `.env`; the CLI's conventional fallback port is `8765`. If the service starts at a different port, fix the service settings rather than trusting a success on an unrelated listener. Configuration can change without the running process using the new values. The CLI does not dump environment values or query the authenticated debug API.

## Backups

The Windows task `GSSGManagerBackup` copies and checks the database every night at 02:30 into `data\backups\nightly` and keeps the newest seven. Install it once per server, from an elevated PowerShell in the checkout:

```powershell
.\scripts\install-backup-task.ps1 -DatabaseOnly
Start-ScheduledTask -TaskName GSSGManagerBackup
```

`mng status` shows the age of the last copy and is `DEGRADED` with `backup_late` after 36 hours, or `backup_missing` when there is none. To see why, run `.\scripts\backup-db.ps1 -DatabaseOnly`: it prints the error. A copy that would leave less than 3 GB free is refused and the older copies stay.

This copy is on the same disk as the live database, and it does not hold uploaded files. It protects against a wrong change or a damaged database, not against losing the disk. `install-backup-task.ps1 -TaskName GSSGManagerFullBackup -Dest <second disk>` without `-DatabaseOnly` copies the files too. Keep the separate task name: the default name would replace the nightly database task. Each of its copies is as large as all the files together. The copies that `mng update` makes are for going back from an update and are kept separately.

## Monitoring and CI

Use `mng health -Json` for frequent local probes: one loopback request with a 1.5-second budget, no log scanning, exit `0` for a valid `status=ok`/version/uptime payload and `1` otherwise. `health.kind` distinguishes `ok`, `http`, `transport`, `invalid`, and `config`. It is not a login, database, asset, or external-route check.

Use `mng status -Json` for incident snapshots. It writes one JSON object with `schema_version: 1`, `status`, `reasons`, `next_command`, and separate `service`, `health`, `listener`, `release`, `issues`, `backup`, `config_problems`, and `host` fields. The additive `host` object contains `state`, `uptime_seconds`, `total_physical_bytes`, `free_physical_bytes`, and `available_commit_bytes`. Existing health/listener metrics remain numeric seconds/bytes. Unknown measurements are `null`; inspect `issues.state` and `issues.truncated` before using counts. Read the `status` field rather than the status command's process exit code.

Open Actions → **checks** → the run for the intended SHA/event → **mng-windows (1)** to **(6)**, one machine for each slow test group. On a PR, use the latest run. CI runs the Windows tests for management-script changes and for changes outside its known input groups (including workflow and ruleset changes). It skips them on unrelated PRs. After merge, every `push` run on `main` runs both management suites on Windows PowerShell 5.1 and Pester 4.10.1. The job summary reports the results from isolated fixtures, not a live service. The jobs are not a required PR context, but contribute to the canonical post-merge result used for release approval.
