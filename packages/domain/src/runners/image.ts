/**
 * Where the runner image is published (`.github/workflows/runner-images.yml`): tagged `sha-<commit>` for
 * the head commit of each push to `main` (a merge queue batch is one push), whose app image names it, and
 * for each release's own commit, which its release names.
 */
export const RUNNER_IMAGE = "ghcr.io/polystartup/dispand-runner";

/**
 * The runner image built from the server's own commit, so the two speak the same protocol:
 * `sha-` and the commit's first 7 characters, as the runner images workflow tags it. A server whose build
 * recorded no commit (development, a build by hand) names `latest`.
 */
export function runnerImage(commit: string | undefined): string {
  return `${RUNNER_IMAGE}:${commit ? `sha-${commit.slice(0, 7)}` : "latest"}`;
}

/** Where every setup target runs the supervisor, in the container they all name `dispand-runner`. */
const CONTAINER = "docker exec -it dispand-runner dispand-runner";

/**
 * The command that pairs a container runner with `server`, in its container on any setup target
 * (prefixed with `sudo` where the login user isn't in the docker group). It asks for the code.
 */
export const pairCommand = (server: string) => `${CONTAINER} pair --server ${server} --root /var/lib/dispand-runner/work`;

/**
 * The command that takes a container runner that is paired already to `server`, which has it from a loaded copy of its workspace:
 * it keeps its pairing, so it is the same runner there (`move` in `apps/runner/src/main.ts`).
 */
export const moveCommand = (server: string) => `${CONTAINER} move --server ${server}`;

/**
 * The commands that make a container runner run the image built from `commit`, on each setup
 * target, then recreate its container with the same volume: its pairing, sign-ins and model keys
 * stay. The image is given the way the target takes it (`DISPAND_RUNNER_IMAGE`) and also tagged
 * `latest`, which a target set up before it took one runs.
 */
export function imageUpdate(commit: string | undefined) {
  const image = runnerImage(commit);
  const latest = `${RUNNER_IMAGE}:latest`;
  // The script of the server's own commit: it starts the container again on that image.
  const script = `https://raw.githubusercontent.com/polystartup/dispand/${commit ?? "main"}/deploy/runner/cloud-init.sh`;
  return {
    image,
    // In the folder of its compose.yaml: the last `DISPAND_RUNNER_IMAGE` line of `.env` wins (on a line
    // of its own, whether or not the file ends with one; given to `up` too, over any value the shell
    // exports), and `up`
    // recreates the container on it, never pulling `latest` over the retagged image.
    compose: `docker pull ${image} && docker tag ${image} ${latest} && printf '\\nDISPAND_RUNNER_IMAGE=%s\\n' ${image} >> .env && DISPAND_RUNNER_IMAGE=${image} docker compose up -d --pull never -t 480`,
    // Each stop gives the runner its 8 minutes to drain (its turns end or are held at a safe point); an older one stops sooner.
    // A machine set up by cloud-init.sh (any cloud, the AWS and Azure templates, the VM images). The
    // script is fetched first, into a file of the operator's own (a failed download changes nothing);
    // then the runner is stopped and removed (forced, should it have restarted meanwhile), and a
    // removal that finds no container goes on, so a run cut short is safe to run again.
    vm: `f="$(mktemp)" && curl -fsSL ${script} -o "$f" && sudo docker pull ${image} && sudo docker tag ${image} ${latest} && { sudo docker stop -t 480 dispand-runner; sudo docker rm -f dispand-runner; sudo env DISPAND_RUNNER_IMAGE=${image} bash "$f"; }; rm -f "$f"`,
  };
}
