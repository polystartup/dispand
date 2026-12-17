#!/usr/bin/env bash
# Pulls an image of Docker Hub for CI: `.github/pull-image.sh <name>:<tag>@sha256:<digest>`
# (an official image is `library/<name>`). From Google's mirror first, since Docker Hub limits and
# at times refuses GitHub's shared runners, then from Docker Hub, since the mirror has a quota too:
# five tries on each, with growing pauses that outlast a quota counted per minute. The digest makes
# both the same image.
# Prints the reference Docker now has the image under: run that one. Assign it on a line of its own
# (`image=$(.github/pull-image.sh …)`): elsewhere, bash carries on when the pull failed.
set -euo pipefail

for registry in mirror.gcr.io docker.io; do
  docker image inspect "$registry/$1" >/dev/null 2>&1 && echo "$registry/$1" && exit
done
for registry in mirror.gcr.io docker.io; do
  for pause in 5 10 20 40 0; do
    docker pull -q "$registry/$1" >&2 && echo "$registry/$1" && exit
    sleep "$pause"
  done
  echo "::warning::$registry did not serve $1" >&2
done
echo "::error::No registry served $1" >&2
exit 1
