#!/usr/bin/env bash
# Local inventory only. Refresh origin/main in each clone before release decisions.
set -euo pipefail
export GIT_OPTIONAL_LOCKS=0
if (($# == 0)); then set -- "$HOME/Projects/sentinel" "$HOME/sentinel"; fi
seen=()
failed=0
for root; do
    if ! common=$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null); then
        printf 'Unavailable checkout: %s\n' "$root" >&2
        failed=1
        continue
    fi
    for previous in "${seen[@]}"; do
        [[ $common -ef $previous ]] && continue 2
    done
    seen+=("$common")
    printf '\nCheckout: %s\n' "$root"
    if base=$(git -C "$root" rev-parse --verify 'refs/remotes/origin/main^{commit}' 2>/dev/null); then
        printf 'Local origin/main: %s\n' "$base"
        git -C "$root" for-each-ref --no-merged="$base" --sort=-committerdate \
            --format='branch %(refname:short) %(objectname:short) %(committerdate:short) %(upstream:short) %(upstream:track)' refs/heads || failed=1
    else
        printf 'No origin/main: branch inventory incomplete\n' >&2
        failed=1
    fi
    # Keep the porcelain stream NUL-delimited: paths can contain spaces or newlines.
    git -C "$root" worktree list --porcelain -z | (
      result=0 path= head= label=
      while IFS= read -r -d '' field; do
        case $field in
            'worktree '*) path=${field#worktree } ;;
            'HEAD '*) head=${field#HEAD } ;;
            'branch '*) label=${field#branch refs/heads/} ;;
            detached) label=detached ;;
            bare) label=bare ;;
            '')
                printf 'worktree %q %s %.12s\n' "$path" "${label:-unknown}" "$head"
                if [[ $label != bare ]]; then
                    git -C "$path" status --porcelain=v1 --untracked-files=normal || result=1
                fi
                path= head= label= ;;
        esac
      done
      exit "$result"
    ) || failed=1
done
exit "$failed"
