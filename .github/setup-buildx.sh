#!/usr/bin/env bash
# Makes a BuildKit builder and the one this job builds with: `.github/setup-buildx.sh`.
# Not docker/setup-buildx-action, which first pulls the image itself and fails if it is refused.
# Buildx asks for the image again too, but then uses the one pulled here.
set -euo pipefail
image=$("$(dirname "$0")/pull-image.sh" moby/buildkit:buildx-stable-1@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c)
config=$(mktemp)
# The Dockerfiles' images: BuildKit goes to Docker Hub itself when the mirror refuses.
printf '[registry."docker.io"]\n  mirrors = ["mirror.gcr.io"]\n' >"$config"
docker buildx create --use --bootstrap --driver docker-container --driver-opt "image=$image" --buildkitd-config "$config"
rm "$config"
