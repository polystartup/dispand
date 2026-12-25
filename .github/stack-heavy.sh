#!/usr/bin/env bash
# Whether this run takes the heavy jobs (unit, PostgreSQL, browser, installer, image and sandbox
# tests): prints heavy=true or heavy=false (to $GITHUB_OUTPUT when set). It is false only on a pull
# request without the `full-ci` label that an open pull request from this repository is based on,
# whose head holds this one's head (a lower one of a stack: the one above runs them on a head that
# holds this commit). Everything else is heavy: the merge queue, main, a pull request from a fork,
# the top of a stack, a lower one pushed since the one above was updated, and any lookup that fails.
# Reads the labels and the pull requests above from GitHub when it runs, not from the event, so a
# re-run sees a label added or a pull request closed since.
# Two-step CI: with QUEUE_ONLY=true (the repository variable HEAVY_IN_QUEUE_ONLY), every pull request
# from this repository without the label is light, and only the merge queue runs the heavy jobs:
# GitHub's (merge_group) or Mergify's, whose batches run on draft pull requests from its
# mergify/merge-queue/ branches.
# Environment: EVENT, REPO, PR, HEAD_REF, HEAD_SHA, HEAD_REPO, QUEUE_ONLY, and GH_TOKEN for gh.
set -uo pipefail
heavy=true
if [ "$EVENT" = pull_request ] && [ "$HEAD_REPO" = "$REPO" ]; then
  if forced=$(gh pr view "$PR" -R "$REPO" --json labels --jq 'any(.labels[]; .name == "full-ci")') &&
    above=$(gh pr list -R "$REPO" --base "$HEAD_REF" --state open --json headRefOid,isCrossRepository \
      --jq '.[]|select(.isCrossRepository|not)|.headRefOid'); then
    if [ "$forced" = false ] && [[ $HEAD_REF == mergify/merge-queue/* ]]; then
      : # Mergify's batch: the merge queue runs everything
    elif [ "$forced" = false ] && [ "${QUEUE_ONLY:-}" = true ]; then
      heavy=false
    elif [ "$forced" = false ]; then
      for sha in $above; do
        # "identical" or "ahead": that head holds this one.
        status=$(gh api "repos/$REPO/compare/$HEAD_SHA...$sha" --jq .status) || continue
        case $status in identical | ahead) heavy=false && break ;; esac
      done
    fi
  else
    echo "::warning::Couldn't read this pull request's stack: running everything."
  fi
fi
echo "heavy=$heavy"
[ -z "${GITHUB_OUTPUT:-}" ] || echo "heavy=$heavy" >>"$GITHUB_OUTPUT"
