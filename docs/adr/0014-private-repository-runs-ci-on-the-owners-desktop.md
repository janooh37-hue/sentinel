---
status: accepted
---

# A private repository runs its CI on the owner's desktop

GitHub's machines are free for public repositories. A private one on GitHub Free
gets $12 of compute a month, and this repository's checks would use that up in
a few days. Self-hosted runners cost nothing. ADR 0011 ruled them out because
the repository was public: anyone could open a pull request that runs code on
them. A private repository does not have that problem.

## Decision

- `checks.yml` and `templates.yml` choose the machine themselves. Public: GitHub's
  machines, always. Private with the repository variable `CI_RUNNER`: the runner
  with that label. Private without it: GitHub's machines, at a cost.
- The runners live on `dtop`, never on `GSSGIT`. Each job gets a new container with
  no host folder, no Docker socket and no GitHub login, because `dtop` holds keys
  that reach production. Only a download cache outlives a job.
- `runner.sh` asks GitHub before every job and takes none while the repository is
  public.
- The `mng` tests need Windows PowerShell, so they stay on GitHub's machines. In a
  private repository they run only when something they read has changed.

## Consequences

- When `dtop` is off or asleep, checks wait, for at most a day, and then fail. Until
  they pass, `mng update` refuses the new version. Deleting `CI_RUNNER` sends the
  next run to GitHub's machines.
- Four containers of four CPUs replace up to 17 machines, so a run takes longer.
- A job can still reach the network of `dtop`. Code from outside the project must not
  run there without a look at it first.
- GitHub Free does not enforce rulesets on a private repository: nothing stops a merge
  with red checks. `mng update` still refuses a commit that is not green.
