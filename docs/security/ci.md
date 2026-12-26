# GitHub Actions and SonarQube Cloud

- **Only the SonarQube scan job can request a GitHub OIDC token for analysis.**
  [The CI caller](../../.github/workflows/ci.yml) delegates `id-token: write` to the reusable
  workflow. [That workflow](../../.github/workflows/node-ci.yml) grants it only to the
  `sonar` job. The scan runs on pushes to `main` and same-repository pull requests, with
  Dependabot excluded. Fork pull requests and merge-queue runs, GitHub's or Mergify's
  (its `mergify/merge-queue/` batch branches), cannot take this path.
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
