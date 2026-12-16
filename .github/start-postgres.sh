#!/usr/bin/env bash
# Starts an empty PostgreSQL for CI and waits until it answers:
# `.github/start-postgres.sh <container> <password> [docker run option…]`. Its user and its
# database are both `dispand`. In a step, not a job's `services`: GitHub gives up on a service's
# image after three tries a few seconds apart.
set -euo pipefail
name="$1" password="$2"
# The image deploy/compose.yaml pins, initialized as there (Dependabot updates that file only).
image=$("$(dirname "$0")/pull-image.sh" library/postgres:18@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328)
docker run -d --name "$name" "${@:3}" \
  -e POSTGRES_USER=dispand -e POSTGRES_PASSWORD="$password" \
  -e POSTGRES_INITDB_ARGS="--locale-provider=builtin --locale=C.UTF-8" \
  "$image" >/dev/null
for _ in $(seq 60); do
  # Over TCP: the temporary server that initializes the database answers on its socket only.
  docker exec "$name" pg_isready -q -h 127.0.0.1 -U dispand && exit
  sleep 1
done
echo "::error::PostgreSQL did not start"
docker logs "$name"
exit 1
