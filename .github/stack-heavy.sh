#!/usr/bin/env bash
# Whether this run takes the heavy jobs (unit, PostgreSQL, browser, installer, image and sandbox
# tests): prints heavy=true or heavy=false (to $GITHUB_OUTPUT when set). It is false only on a pull
# request that another open pull request is based on (a lower one of a stack: the one on top runs
# them on a head that holds this one) and that has no `full-ci` label. Everything else is heavy: the
# merge queue, main, a pull request from a fork, the top of a stack, and any lookup that fails.
# Reads the labels and the pull requests above from GitHub when it runs, not from the event, so a
# re-run sees a label added or a pull request closed since.
# Environment: EVENT, REPO, PR, HEAD_REF, HEAD_REPO, and GH_TOKEN for gh.
set -uo pipefail
heavy=true
if [ "$EVENT" = pull_request ] && [ "$HEAD_REPO" = "$REPO" ]; then
  if forced=$(gh pr view "$PR" -R "$REPO" --json labels --jq 'any(.labels[]; .name == "full-ci")') &&
    above=$(gh pr list -R "$REPO" --base "$HEAD_REF" --state open --json number --jq length); then
    [ "$forced" = false ] && [ "$above" -gt 0 ] 2>/dev/null && heavy=false
  else
    echo "::warning::Couldn't read this pull request's stack: running everything."
  fi
fi
echo "heavy=$heavy"
[ -z "${GITHUB_OUTPUT:-}" ] || echo "heavy=$heavy" >>"$GITHUB_OUTPUT"
