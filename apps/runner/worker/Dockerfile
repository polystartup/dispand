# syntax=docker/dockerfile:1@sha256:4edf897a3ffa55b89f906fc8cc78afdb3f1834cc9c7083565e611a8a7d5fe99e
# The worker: one per conversation, started by the supervisor (`apps/runner/Dockerfile`), which
# names it by digest. It holds Codex and nothing of the runner: no config, token or login.
# Build from the repository root: `docker build -f apps/runner/worker/Dockerfile .`
FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
# git and ripgrep for the CLIs' own tools, curl for a command that downloads (through the worker's proxy). Python 3 with pypdf, reportlab, openpyxl and python-docx,
# poppler's pdftotext and pdftoppm, unzip and jq, so a session reads and writes PDFs, spreadsheets and Word
# files: the image is read-only and its home fresh at each launch, so a session can't add them.
# Debian's packages, from the base image's release; their licenses are in /usr/share/doc. `gpg` stands in
# for the whole gnupg suite poppler's signature library would otherwise pull (about 10 MB on disk).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ripgrep curl ca-certificates \
    python3 python3-pypdf python3-reportlab python3-openpyxl python3-docx poppler-utils unzip jq gpg \
 && rm -rf /var/lib/apt/lists/*
# Codex, the same version as the supervisor: one lockfile for both images. Claude Code is the
# supervisor's install, bound read-only at /opt/claude-code (src/sandbox/worker.ts).
# Corepack, from the same lockfile, gives pnpm and Yarn at the version a project's packageManager names. It downloads
# them to COREPACK_HOME, the run folder's cache (src/workdir.ts), through the worker's proxy: `--use-env-proxy` for its
# own fetch alone, never for what the package manager then runs.
COPY apps/runner/clis/package.json apps/runner/clis/package-lock.json /opt/dispand-clis/
RUN cd /opt/dispand-clis \
 && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && ln -s /opt/dispand-clis/node_modules/.bin/codex /usr/local/bin/ \
 && for pm in pnpm pnpx yarn yarnpkg; do \
      printf '#!/bin/sh\nexec node --use-env-proxy /opt/dispand-clis/node_modules/corepack/dist/%s.js "$@"\n' "$pm" > /usr/local/bin/$pm \
      && chmod 755 /usr/local/bin/$pm; \
    done \
 && mkdir /opt/claude-code \
 && ln -s /opt/claude-code/node_modules/.bin/claude /usr/local/bin/claude \
 && npm cache clean --force
# Its third-party notices: Codex and Corepack.
RUN --mount=type=bind,source=scripts/third-party-notices.ts,target=/tmp/notices.ts \
    --mount=type=bind,source=LICENSE,target=/tmp/LICENSE \
    --mount=type=bind,source=NOTICE,target=/tmp/NOTICE \
    mkdir -p /usr/share/doc/dispand \
 && cp /tmp/LICENSE /tmp/NOTICE /usr/share/doc/dispand/ \
 && node /tmp/notices.ts /usr/share/doc/dispand/THIRD_PARTY_NOTICES.md /opt/dispand-clis/node_modules
# The image's CLIs are the pinned ones: no self-update.
ENV DISABLE_AUTOUPDATER=1
USER 1000:1000
WORKDIR /workspace
