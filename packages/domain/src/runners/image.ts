/** Where the runner image is published: the publish workflow of this repository pushes it on every commit of `main`. */
export const RUNNER_IMAGE = "ghcr.io/polystartup/dispand-runner";

/**
 * The runner image built from the server's own commit, so the two speak the same protocol:
 * `sha-` and the commit's first 7 characters, as the publish workflow tags it. A server whose build
 * recorded no commit (development, a build by hand) names `latest`.
 */
export function runnerImage(commit: string | undefined): string {
  return `${RUNNER_IMAGE}:${commit ? `sha-${commit.slice(0, 7)}` : "latest"}`;
}

/**
 * The commands that make a container runner run the image built from `commit`, on each setup
 * target. The targets run `latest`, so the image is pulled and tagged `latest` there, then the
 * container is recreated with the same volume: its pairing, sign-ins and model keys stay.
 */
export function imageUpdate(commit: string | undefined) {
  const image = runnerImage(commit);
  const latest = `${RUNNER_IMAGE}:latest`;
  // The script of the server's own commit: it starts the container again on the retagged image.
  const script = `https://raw.githubusercontent.com/polystartup/dispand/${commit ?? "main"}/deploy/runner/cloud-init.sh`;
  return {
    image,
    // In the folder of its compose.yaml: `up` recreates the container on the retagged image, never pulling `latest` over it.
    compose: `docker pull ${image} && docker tag ${image} ${latest} && docker compose up -d --pull never -t 30`,
    // A machine set up by cloud-init.sh (any cloud, the AWS and Azure templates, the VM images). The
    // script is fetched first, into a file of the operator's own (a failed download changes nothing);
    // then the runner is stopped and removed (forced, should it have restarted meanwhile), and a
    // removal that finds no container goes on, so a run cut short is safe to run again.
    vm: `f="$(mktemp)" && curl -fsSL ${script} -o "$f" && sudo docker pull ${image} && sudo docker tag ${image} ${latest} && { sudo docker stop -t 30 dispand-runner; sudo docker rm -f dispand-runner; sudo bash "$f"; }; rm -f "$f"`,
  };
}
