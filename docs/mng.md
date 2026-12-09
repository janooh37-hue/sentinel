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

## Logs and configuration

The default source is the UTF-8 JSON-lines application log (`gssg.log`, including up to five numbered rotations), under `GSSG_DATA_DIR\logs` or the checkout's `data\logs`. Use `-Level` as a minimum severity (`DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL`); `mng warnings` and `mng errors` select warning-or-higher and error-or-higher app records. `-Since` accepts an offset-bearing ISO timestamp or durations such as `30m`, `2h`, or `1d`. Filters apply before `-Tail`. A log tail reads at most 512 KiB of history; older matches can exist beyond that sample. `-Follow` emits new complete lines, including after rotation, and warns if its trailing read budget skips a rotation backlog. Use `-Tail 0 -Follow` to skip history and Ctrl+C to stop.

`-Source stdout`, `-Source stderr`, and legacy `-Stderr` show raw service redirection without time/severity filters. They can contain startup output missing from the app log and may also echo app messages. `-Source events` shows recent Windows Service Control Manager/NSSM events for this service (last 24 hours unless overridden); it is a bounded snapshot, not a stream. Logs and event messages are for operators; review them before sharing.

When readable, the CLI uses the Windows NSSM registration for the service environment, working directory, and stdout/stderr paths. Without that registration it reads `GSSG_PORT` and `GSSG_DATA_DIR` from the shell, then `.env`; the CLI's conventional fallback port is `8765`. If the service starts at a different port, fix the service settings rather than trusting a success on an unrelated listener. Configuration can change without the running process using the new values. The CLI does not dump environment values or query the authenticated debug API.

## Monitoring and CI

Use `mng health -Json` for frequent local probes: one loopback request with a 1.5-second budget, no log scanning, exit `0` for a valid `status=ok`/version/uptime payload and `1` otherwise. `health.kind` distinguishes `ok`, `http`, `transport`, `invalid`, and `config`. It is not a login, database, asset, or external-route check.

Use `mng status -Json` for incident snapshots. It writes one JSON object with `schema_version: 1`, `status`, `reasons`, `next_command`, and separate `service`, `health`, `listener`, `release`, `issues`, `config_problems`, and `host` fields. The additive `host` object contains `state`, `uptime_seconds`, `total_physical_bytes`, `free_physical_bytes`, and `available_commit_bytes`. Existing health/listener metrics remain numeric seconds/bytes. Unknown measurements are `null`; inspect `issues.state` and `issues.truncated` before using counts. Read the `status` field rather than the status command's process exit code.

Open Actions → **checks** → the run for the intended SHA/event → **mng-windows**. On a PR, use the latest run. CI runs the Windows tests for management-script changes and for changes outside its known input groups (including workflow and ruleset changes). It skips them on unrelated PRs. After merge, every `push` run on `main` runs both management suites on Windows PowerShell 5.1 and Pester 4.10.1. The job summary reports the results from isolated fixtures, not a live service. The job is not a required PR context, but contributes to the canonical post-merge result used for release approval.

A skipped Windows job on a documentation-only PR means Pester did not run.
