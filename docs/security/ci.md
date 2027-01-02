# GitHub Actions, SonarQube Cloud and Mergify Test Engine

- **Only the SonarQube scan job and the test results job can request a GitHub OIDC token.**
  [The CI caller](../../.github/workflows/ci.yml) delegates `id-token: write` to the reusable
  workflow. [That workflow](../../.github/workflows/node-ci.yml) grants it only to the
  `sonar` job. The scan runs on pushes to `main` and same-repository pull requests, with
  Dependabot excluded. Fork pull requests and merge-queue runs, GitHub's or Mergify's
  (its `mergify/merge-queue/` batch branches), cannot take this path.
  [The CI caller](../../.github/workflows/ci.yml)'s `test-results` job is the other one. It checks
  out no code and runs none of the repository's: it downloads the test jobs' JUnit artifacts and
  uploads them with the pinned `mergifyio/gha-mergify-ci` action. Mergify's trust policy exchanges
  its token for a CI Reporting token on this repository only. Neither token can publish to npm,
  whose trusted publisher accepts only `release-please.yml` in the `release` environment.
- **Only jobs in the `release` environment publish to npm, and release tags never move.** The jobs that publish (the
  app image, the runner images, the npm installer, the release's VM images) run in the `release` environment, which
  only `main` deploys to; npm's trusted publisher names `release-please.yml` and that environment. Its `npm-next` job publishes
  each push to `main` that makes no release under the `next` tag only, never `latest`, with the runner VM image `latest` points to
  then (the release's installer takes its own run's attested image). A tag ruleset with
  no bypass keeps any `v*` tag from being moved or deleted.
- **Mergify Test Engine only lists unstable tests.** Retries and quarantine are off. Every step of
  the upload may fail without failing the run, and no required check waits for it. It receives test
  names, files, durations, outcomes and the first line of each failure message (at most 300
  characters). The job drops the tests' output, stack traces and the runner's host name before the
  upload. Fork and Dependabot pull requests get no token and upload nothing. Mergify's batch
  branches upload like any pull request from this repository: their code is what was queued.
- **Pull request runs read the stack and may re-run their own workflows, nothing more.**
  [The stack check](../../.github/workflows/stack.yml) gets `pull-requests: read` to see whether
  another open pull request is based on this one and whether it carries the `full-ci` label. It
  passes the head branch's name to `gh` through the environment, never through a shell, and any
  failed lookup runs every test. [The label's workflow](../../.github/workflows/full-ci.yml) gets
  `actions: write`, and only for the `full-ci` label on a pull request from this repository: it
  re-runs that head's runs, so anyone who may label a pull request (triage access) can re-run its CI
  and nothing else. It checks out no code.
- **The credential is short-lived and scoped to the Dispand SonarQube Cloud project.**
  SonarQube Cloud's GitHub repository binding controls which identity it accepts. The pinned
  SonarQube auth action exchanges the job's identity token for a project analysis token
  immediately before the pinned scanner runs. The job uses no stored SonarQube secret and
  checkout does not persist Git credentials.
- **The scan sends public repository source, SCM metadata and unit-test coverage to
  SonarQube Cloud.** Full Git history is available in the checkout for new-code detection
  and blame. The job downloads only the LCOV artifacts and requires all four reports to be
  non-empty before authenticating. The workflow enforces those conditions. No separate test
  exercises the event filters or SonarQube's repository binding.
