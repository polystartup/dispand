# Dispand

[![Quality gate status](https://sonarcloud.io/api/project_badges/measure?project=polystartup_dispand&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=polystartup_dispand)

Status: Prototype

Dispand is an open-source, event-driven platform for running agents and automating work across
any business domain. See `docs/PRODUCT.md` for what it is and `docs/ARCHITECTURE.md` for how it
is built.

Try it on your computer, with Node.js 26 and nothing else: `npx dispand try` (`docs/user/get-started/try-it.md`).
Self-hosting (Docker Compose behind your reverse proxy): `docs/user/self-hosting/install.md`. Connecting mail:
`docs/services/gmail.md` and `docs/services/microsoft-365.md`.
Security: `SECURITY.md` and `docs/security/`.
Licensed under the Apache License 2.0 (`LICENSE`). Each image holds it with `NOTICE` and the
third-party notices of what it ships, written at build time (`scripts/third-party-notices.ts`), in
`/usr/share/doc/dispand/`.

```sh
mise install      # Node and pnpm, at the versions in .mise.toml
pnpm install
pnpm run dev
```

## Contributing

Open a pull request against `main`, with a [Conventional Commits](https://www.conventionalcommits.org/)
title (`feat(web): ...`): it becomes the commit on `main`, and the changelog is generated from it.
Run `pnpm run format` to format your changes with Prettier (`lint` fails on unformatted files).
Before pushing, run `pnpm run lint && pnpm run typecheck && pnpm run test && pnpm run build`.
CI also runs `pnpm run lint:types`, the type-aware lint (`oxlint --type-aware`), which takes about a
minute and up to 4 GB of memory: run it when it fails. Why Oxlint: [Linting](docs/architecture/linting.md).
Pull requests are squash-merged through Mergify's merge queue (`.mergify.yml`), which tests up to
three of them together on top of `main`, then merges each as its own commit: a pull request needn't
be up to date with `main`, only free of conflicts.
In a stack of pull requests, the lower ones run only the quick checks (lint, typecheck, build,
scrub, dependency review). The one on top runs the unit, end-to-end, installer, image and sandbox
tests on a head that holds them all, and the merge queue runs everything on each batch. The
`full-ci` label runs everything on a lower one too. Queued from the one on top, a stack lands bottom
first, in batches of up to three.

CI sends Vitest coverage to [SonarQube Cloud](https://sonarcloud.io/project/overview?id=polystartup_dispand)
on pushes to `main` and same-repository pull requests with GitHub OIDC access. Enable secretless
analysis for the SonarQube Cloud organization and turn off Automatic Analysis in the project's
**Administration → Analysis Method** to let CI publish coverage.
