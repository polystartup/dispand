# A runner with Docker Compose

`compose.yaml` runs the runner's supervisor on any Linux host or NAS with Docker Compose. It
publishes no port: the runner connects out to Dispand. Its state (pairing, CLI logins, model
keys) is the `dispand-runner` volume.

The supervisor gets the Docker socket, which is root on this host, and its group, to start one
worker per conversation; nothing else does. Workers never reach the host's own addresses: the
supervisor reads them at each check. Install gVisor (`runsc`) and register it with Docker for
every session mode (`cloud-init.sh` in the folder above shows how). Without it, the runner runs
only the modes verified under Docker's default runtime and refuses the others.

## Run it

From this folder:

```sh
printf 'DOCKER_GID=%s\n' "$(stat -c %g /var/run/docker.sock)" > .env
echo 'DISPAND_RUNNER_IMAGE=<image>' >> .env
docker compose pull
docker compose up -d
```

`<image>` is the runner image Dispand names when you add a runner, built from its own commit: a
runner must speak exactly its server's protocol, and `latest` (without that line) follows `main`.
`.env` keeps both values for later Compose commands. With rootless Docker or Docker Desktop,
whose network isn't the machine's, also add the machine's addresses to it
(`DISPAND_HOST_ADDRESSES=<addresses>`): without them, the runner refuses every session. That
list doesn't follow the machine: give it addresses that don't change, or when they do, update
`.env` and run `docker compose up -d` (a restart keeps the old list). To update, set the image
Dispand names in `.env`, then run `docker compose pull && docker compose up -d -t 30`, which gives
the runner the time to stop; the volume keeps the pairing and the model keys.

## Pair it

In Dispand, add a runner to get a pairing code, then:

```sh
docker exec -it dispand-runner dispand-runner pair --server https://<your Dispand> --root /var/lib/dispand-runner/work
```

It asks for the code (never pass it on the command line). The running supervisor connects as
soon as it is paired, without a restart.

Then set the provider API key the workers use (`anthropic` or `openai`; it asks for the key),
and restart the runner:

```sh
docker exec -it dispand-runner dispand-runner model-key anthropic
docker compose restart runner
```

Remove it: `docker compose down --volumes`, then revoke the runner in Dispand.
