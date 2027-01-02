---
status: accepted
---

# Deploys stay manual; no runner on the production server

Merging to `main` now requires green CI (spec #329), so it is tempting to take
the next step and deploy every merge automatically. That needs something that
can act on the production server `GSSGIT`: a GitHub Actions runner installed on
it, or a hosted runner holding a credential that reaches it. The repository is
public. Anyone can open a pull request, and a pull request can change the
workflows it runs. A runner on `GSSGIT`, or a deploy credential in Actions
secrets, would put a stranger's code one workflow mistake away from live HR
records, the Word COM session and the server's `.env` secrets. GitHub itself
recommends self-hosted runners only for private repositories.

## Decision

- Deploys stay manual. A person runs `mng update` on `GSSGIT`, directly or
  through the `deploy` skill. There is no runner of any kind on `GSSGIT` and no
  deploy credential in GitHub. A test-only runner on the owner's desktop is
  allowed while the repository is private
  ([ADR 0014](0014-private-repository-runs-ci-on-the-owners-desktop.md)).
- `mng update` pins the freshly fetched canonical `origin/main` SHA. It
  asks the GitHub API to approve that exact SHA before changing the checkout,
  without a token while the repository is public and with a read-only token when
  it is private. The canonical `checks.yml` run for the push to
  `main` must complete successfully, and every required context from the
  installed committed main ruleset must succeed under GitHub Actions in that
  run's check suite. A partial rerun may reuse unaffected jobs; only the
  newest job per required context counts. Missing, ambiguous, wrong-source,
  pending, or unreachable evidence fails closed. Recovery with `mng deploy`
  verifies the checked-out SHA is in fetched canonical `main` history, repeats
  the gate for that SHA even if main advanced, and never advances Git.
- Branch protection and release approval are intentionally different. The
  Windows `mng-windows` job is not a required PR context, but its outcome affects
  the canonical push workflow on commits that include it; earlier commits do
  not need a job absent from their workflow.
- `mng update -Force` (also accepted by `deploy`) is an explicit, recorded CI
  exception. It does not bypass checkout, service registration, or activation
  checks.

## Considered options

- Self-hosted runner on `GSSGIT` deploying on push to `main`: rejected; it runs
  workflow code on the production server of a public repository.
- Hosted runner deploying over SSH or the tailnet: rejected; it puts a
  production credential in Actions secrets, reachable by any workflow that
  lands on `main`.
- Manual deploy with a green-commit gate and a `-Force` override: taken.

## Consequences

- A merge does not ship until someone runs `mng update`; production can lag
  `main`, and the `deploy` skill shows what will ship.
- A red or still-running `main` commit cannot ship by accident. With CI or
  GitHub down, only `-Force` ships, and it says so on screen.
- Approval is not activation. The local verified receipt is written only
  after the approved checkout, candidate database revision, served bundle
  and newly started Windows-service listener have been checked. Status can
  attribute a live SHA only to that listener's PID and start time, not to
  the checkout or its reflog.
- A person starts every deploy and every database restore. `mng` may return to
  the previous version by itself only when no migration has started.
- The approval check needs no GitHub credential while the repository is public.
  When it is private, `MNG_GIT_TOKEN` needs Actions: Read, and the run's own job
  list is the proof of source: fine-grained tokens cannot read check runs.
- Undoing this decision means revisiting the public-repository risk above, not
  just installing a runner.
