# Running CI on the desktop (`dtop`)

While the repository is public, its checks run on GitHub's machines for free and nothing here is needed. When it is private, `scripts/ci_runner/` runs the same checks on `dtop` for free. The reasons are in [ADR 0014](adr/0014-private-repository-runs-ci-on-the-owners-desktop.md).

## Go private, in this order

1. **While still public:** merge this change and run `mng update` on the server. The server must have the new `mng` before the repository becomes private: the old one reads the check results without a login and would refuse every release.
2. **Token for the server.** On GitHub: Settings → Developer settings → Fine-grained tokens. Only the `sentinel` repository, permissions **Contents: Read** and **Actions: Read**. Put it in the server's `.env` as `MNG_GIT_TOKEN`, with `MNG_GIT_USERNAME`. Note the day it expires. An existing token can be edited to add Actions: Read.
3. **Make the repository private.** Settings → General → Danger Zone → Change visibility.
4. **Start the runners** on `dtop`, from an up-to-date checkout:

   ```bash
   scripts/ci_runner/install.sh
   ```

   It needs Docker and the `gh` login of the repository owner. It builds the image, starts four runners, waits until GitHub sees them and then sets `CI_RUNNER`. It refuses to start while the repository is public. For fewer runners: `install.sh 2`.
5. **Test.** Run `mng update` on the server: it must end with `Already verified` or a normal release, not with `is not green`. Then open the next pull request as usual: the first lines of a job must name a `sentinel-ci-…` runner. Do not test by re-running an old run. It remembers that the repository was public and uses paid minutes.
6. **Other clones.** `git fetch origin` on the laptop and on `dtop`. If one asks for a login, run `gh auth login` and `gh auth setup-git` there.

## Every day

| Question | Command on `dtop` |
| --- | --- |
| Are the runners up? | `systemctl --user list-units 'sentinel-ci-runner@*'` |
| What did they do? | `journalctl --user -u 'sentinel-ci-runner@*' -n 50` |
| Free the computer for a while | `systemctl --user stop 'sentinel-ci-runner@*'` (checks wait) |
| Take jobs again | `scripts/ci_runner/install.sh` |

Each runner uses up to 4 CPUs and 6 GB, and only while a job runs. A daily timer rebuilds the image when GitHub releases a new runner, because GitHub stops giving jobs to old ones.

## Go back

- **Checks on GitHub's machines again:** `scripts/ci_runner/install.sh --remove` on `dtop`. In a private repository they use the monthly allowance. If a run is already waiting, cancel it and re-run it.
- **Public again:** run `--remove` first, then change the visibility. In the other order, a runner that is already waiting could take a stranger's job.
