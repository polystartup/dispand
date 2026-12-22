# syntax=docker/dockerfile:1@sha256:4edf897a3ffa55b89f906fc8cc78afdb3f1834cc9c7083565e611a8a7d5fe99e
# Build: `docker build .` from the repository root. Runs `apps/web/server.ts` on Node.
# Base images are pinned by digest (Dependabot proposes updates); pnpm is the exact release in
# package.json's `packageManager`, checked against its published SHA-512 before it runs.

FROM node:26-slim@sha256:e4db4c914bf8ad241bd24804fc25d272d89bad97e68cdc8a1414862790a02c39 AS build
ARG PNPM_VERSION=12.17.0
ARG PNPM_SHA512=b8d223ebec04b580a89ed206daa71d1bccb6a1ee1d52efa95cc3b0db75271561df8f0d8e2c43add39c5ec08018af7a8a95108e7090f95a29f88727b7a40fd53d
RUN cd /tmp \
 && npm pack --silent "pnpm@${PNPM_VERSION}" \
 && echo "${PNPM_SHA512}  pnpm-${PNPM_VERSION}.tgz" | sha512sum -c - \
 && npm install -g --ignore-scripts "./pnpm-${PNPM_VERSION}.tgz" \
 && rm "pnpm-${PNPM_VERSION}.tgz"
WORKDIR /repo
# The manifests and the lockfile first: the install layer is rebuilt only when they change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/runner/package.json apps/runner/
COPY apps/web/package.json apps/web/
COPY packages/domain/package.json packages/domain/
COPY packages/runner-protocol/package.json packages/runner-protocol/
COPY packages/fakes/package.json packages/fakes/
RUN pnpm install --frozen-lockfile
COPY . .
# `.dockerignore` keeps every node_modules out of this copy, so it leaves the installed ones.
# Builds the web app and the runner; the runner's tarball and install.sh end up in
# `apps/web/dist/client/runner/`, served as static files. DISPAND_WEB_SHELL names the web shell to
# build in (`apps/web/src/shell/contract.ts`), a file the build context holds under `apps/web`.
# DISPAND_COMMIT, the commit built (the publish workflow gives it), names the runner image built from
# the same commit in Settings; without it, Settings names `latest`.
ARG DISPAND_WEB_SHELL=
ARG DISPAND_COMMIT=
# The npm CLI (apps/cli) is not part of the image.
RUN pnpm -r --filter "!./apps/cli" build
# The web app with its production dependencies only, built output included. The server bundle
# imports the domain package (and the domain the runner protocol): each gets its packed form,
# compiled code and `exports` to it, as an entry installing the packages gets it.
RUN pnpm --filter @dispand/web deploy --prod --legacy /out \
 && domain="$(readlink -f /out/node_modules/@dispand/domain)" \
 && protocol="$(readlink -f "${domain}/../runner-protocol")" \
 && pnpm --filter @dispand/domain pack --out /tmp/domain.tgz \
 && pnpm --filter @dispand/runner-protocol pack --out /tmp/runner-protocol.tgz \
 && tar -xzf /tmp/domain.tgz --strip-components=1 -C "${domain}" \
 && tar -xzf /tmp/runner-protocol.tgz --strip-components=1 -C "${protocol}"
# Its third-party notices: the packages it installs, those its two bundles hold (Vite's lists), and
# those its stylesheet holds, which Vite's lists miss (`apps/web/src/styles.css`).
RUN mkdir /notices \
 && cp LICENSE NOTICE /notices/ \
 && node scripts/third-party-notices.ts /notices/THIRD_PARTY_NOTICES.md /out/node_modules \
      apps/web/dist/client/.vite/licenses.json apps/web/dist/server/.vite/licenses.json \
      apps/web/node_modules/tailwindcss apps/web/node_modules/tw-animate-css \
      apps/web/node_modules/@fontsource-variable/hanken-grotesk apps/web/node_modules/@fontsource-variable/sora

FROM node:26-slim@sha256:e4db4c914bf8ad241bd24804fc25d272d89bad97e68cdc8a1414862790a02c39
ENV NODE_ENV=production PORT=3000
# git fetches plugin marketplaces and plugins (packages/domain/src/plugins/git.ts).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build --chown=node:node /out/ ./
COPY --from=build /notices/ /usr/share/doc/dispand/
# PGlite (`DATABASE_URL=pglite:///data/db`) keeps its files here.
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 3000
# The preload hooks the HTTP server, the PostgreSQL driver and fetch for telemetry before they load.
CMD ["node", "--import", "./telemetry-preload.mjs", "server.ts"]
