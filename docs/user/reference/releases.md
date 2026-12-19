---
title: Versions and releases
description: How Dispand is versioned, where release notes are, which versions are supported, and how app.dispand.com and self-hosted installs get a new version.
sidebar:
  order: 4
---

Dispand follows [Semantic Versioning](https://semver.org/). Its commits are [Conventional Commits](https://www.conventionalcommits.org/), and its changelog is generated from them. This page says where to find a version and what you can rely on.

## Where releases are

- **The changelog.** `CHANGELOG.md` in the [Dispand repository](https://github.com/polystartup/dispand) lists each released version with its features and fixes. Read it before you move to a new version.
- **Releases.** [release-please](https://github.com/googleapis/release-please) opens a release pull request that sets the new version and its changelog entry. When that pull request is merged, it tags the commit `v<version>`, and the build publishes the image `<version>` (without the `v`). See the repository's [releases page](https://github.com/polystartup/dispand/releases).
- **Builds of `main`.** Every change merged into `main` is also published, as `latest` and as `sha-<7 characters>`, whether or not a version was released.

:::self-hosted
## Self-hosted installs

You choose the image with `DISPAND_IMAGE_TAG` in `.env`: `latest` (the default), the `sha-` tag of one commit, or a release's version. The self-hosted documentation is published for `main` and for each release: read the one that matches your image.

Only `main` is supported, as the repository's security policy says. To get a fix, security fixes included, upgrade to an image built from `main` after it.

The app migrates its database when it starts, a migration can rewrite or delete rows, and there is no downgrade, so back up before each upgrade. [Upgrade](../self-hosting/upgrade.md) describes the tags, how to verify an image, the steps and the way back. A new version can also stop accepting old runners: see [Update a runner](../runners/update.md).
:::

:::hosted
## app.dispand.com

Dispand upgrades app.dispand.com for you. It runs a specific commit of the same open-source code, plus the code for sign-up, plans and billing. You don't choose the version and there is nothing to apply. This documentation describes the version app.dispand.com runs.

Runners run on your machines, so you update them yourself when a runner shows **Needs an update**: see [Update a runner](../runners/update.md). See [The hosted service](hosted-service.md) for what we run and what stays on your side.
:::

## Open tabs after an upgrade

A browser tab that was open before an upgrade reloads at the next safe moment, such as when you move to another page or come back to the tab. When you have typed text that a reload would lose, it shows "A new version is available." with a **Reload** button instead.

## Reporting a problem

Open an issue on the [repository](https://github.com/polystartup/dispand/issues) for a bug or a missing feature. Report a security problem privately, as [Security model](security.md) says.
