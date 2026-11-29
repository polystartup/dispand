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
 * The commands that make a container runner run `image`, on each setup target. The targets run
 * `latest`, so the image is pulled and tagged `latest` there, then the container is recreated
 * with the same volume: its pairing, sign-ins and model keys stay.
 */
export function imageUpdate(image: string) {
  const latest = `${RUNNER_IMAGE}:latest`;
  return {
    image,
    // In the folder of its compose.yaml: `up` recreates the container on the retagged image, which `pull` would replace.
    compose: `docker pull ${image} && docker tag ${image} ${latest} && docker compose up -d -t 30`,
    // A VM set up by cloud-init.sh (any cloud, the AWS and Azure templates, the VM images): it starts the container again.
    vm: `sudo docker pull ${image} && sudo docker tag ${image} ${latest} && sudo docker stop -t 30 dispand-runner && sudo docker rm dispand-runner && curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/main/deploy/runner/cloud-init.sh | sudo bash`,
  };
}
