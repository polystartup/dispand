// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { AddRunner, TARGETS } = await import("./AddRunner.tsx");
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const IMAGE = "ghcr.io/polystartup/dispand-runner:sha-0123456";
const PAIR = "docker exec -it dispand-runner dispand-runner pair --server https://dispand.test --root /var/lib/dispand-runner/work";

// The repository, by path: jsdom replaces the URL class node:fs knows.
const root = fileURLToPath(import.meta.url).replace(/apps\/web\/src\/.*$/, "");

/** The sheet open on its setup steps. */
async function opened(onConnected = vi.fn()) {
  fake.runners.setup.mockResolvedValue({ pairCommand: PAIR, image: IMAGE, ref: COMMIT });
  fake.runners.list.mockResolvedValue([]);
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AddRunner onCancel={vi.fn()} onConnected={onConnected} />
    </QueryClientProvider>,
  );
  await screen.findByRole("radiogroup", { name: "Where the runner goes" });
  return user;
}

test("AddRunner › shows every target's steps and the pair command, which shows a link to approve the machine: no code to type", async () => {
  const user = await opened();
  for (const target of TARGETS) await user.click(screen.getAllByRole("radio")[TARGETS.indexOf(target)]!);
  expect(screen.getByLabelText("Pair command")).toBeTruthy();
  expect(screen.queryByLabelText("Pairing code")).toBeNull();
  expect(screen.queryByLabelText("Runner name")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Waiting for a new runner to come online…");
});

test("AddRunner › hands over a runner that comes online after it opened, never one that was there before", async () => {
  const onConnected = vi.fn();
  const runner = (id: string, status: string) => ({
    id,
    name: id,
    status,
    kind: "container",
    runnerUpdate: "unavailable",
    lastSeenAt: null,
    tools: [],
    clis: {},
  });
  fake.runners.list.mockResolvedValue([runner("old", "online")] as never);
  fake.runners.setup.mockResolvedValue({ pairCommand: PAIR, image: IMAGE, ref: COMMIT });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AddRunner onCancel={vi.fn()} onConnected={onConnected} />
    </QueryClientProvider>,
  );
  await screen.findByRole("radiogroup", { name: "Where the runner goes" });
  await waitFor(() => expect(fake.runners.list).toHaveBeenCalled());
  expect(onConnected).not.toHaveBeenCalled();
  fake.runners.list.mockResolvedValue([runner("old", "online"), runner("new", "online")] as never);
  await waitFor(() => expect(onConnected).toHaveBeenCalledWith("new"), { timeout: 5000 });
});

test("AddRunner › each setup field is a group its visible label names", async () => {
  const user = await opened();
  await user.click(screen.getByRole("radio", { name: "Any Linux VM" }));
  for (const name of ["User data", "Command to run on the VM"]) {
    const group = screen.getByRole("group", { name });
    // A label screen readers read too, and no name on the value itself, whose role is generic.
    const label = document.getElementById(group.getAttribute("aria-labelledby")!)!;
    expect(label.textContent).toBe(name);
    expect(label.closest("[aria-hidden]")).toBeNull();
    expect(group.querySelector("pre")!.hasAttribute("aria-label")).toBe(false);
  }
});

test("AddRunner › shows the container pair command, never install.sh", async () => {
  const user = await opened();
  // A VM's login user isn't in the docker group; a Compose host's is.
  expect(screen.getByLabelText("Pair command").textContent).toBe(`sudo ${PAIR}`);
  for (const target of ["Docker Compose", "AWS", "Azure", "Google Cloud", "Oracle Cloud", "DigitalOcean", "Linode", "Any Linux VM"]) {
    await user.click(screen.getByRole("radio", { name: target }));
    expect(screen.getByLabelText("Pair command").textContent).toBe(target === "Docker Compose" ? PAIR : `sudo ${PAIR}`);
    expect(document.body.textContent).not.toContain("install.sh");
    // This server's address is in the pair command only, never in a link.
    for (const a of screen.queryAllByRole("link")) expect(a.getAttribute("href")).not.toMatch(/dispand\.test/);
  }
  expect(screen.queryByRole("checkbox")).toBeNull();
});

test("AddRunner › runs the setup files of the server's commit; only the cloud templates that take an image name it", async () => {
  const user = await opened();
  // The image comes from the server at pairing: no step names it, but a template's parameter.
  expect(screen.queryByText(IMAGE)).toBeNull();
  // No VM image until a release carries one.
  expect(TARGETS).toEqual(["vm", "compose", "aws", "azure", "gcp", "oracle", "digitalocean", "linode"]);
  await user.click(screen.getByRole("radio", { name: "Any Linux VM" }));
  // The setup files of the server's commit, never main: a later change to main doesn't reach the machine.
  expect(screen.getByLabelText("Command to run on the VM").textContent).toBe(
    `curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/${COMMIT}/deploy/runner/cloud-init.sh | sudo bash`,
  );
  expect(screen.getByLabelText("User data").textContent).not.toContain("DISPAND_RUNNER_IMAGE");
  await user.click(screen.getByRole("radio", { name: "Docker Compose" }));
  const compose = screen.getByLabelText("Commands to run in a new folder").textContent;
  expect(compose).not.toContain("DISPAND_RUNNER_IMAGE");
  // The host's name, which pairing shows for approval: the container's own is its id.
  expect(compose).toContain(`printf 'DOCKER_GID=%s\\nDISPAND_MACHINE_NAME=%s\\n' "$(stat -c %g /var/run/docker.sock)" "$(hostname)" > .env`);
  expect(readFileSync(root + "deploy/runner/compose/compose.yaml", "utf8")).toContain('DISPAND_MACHINE_NAME: "${DISPAND_MACHINE_NAME:-}"');
  await user.click(screen.getByRole("radio", { name: "AWS" }));
  expect(screen.getByLabelText("Or with the AWS CLI").textContent).toContain(`ParameterKey=RunnerImage,ParameterValue=${IMAGE}`);
});

test("AddRunner › Azure has a deploy button to its template, opened without a referrer; each target links its README", async () => {
  const user = await opened();
  await user.click(screen.getByRole("radio", { name: "Azure" }));
  const deploy = screen.getByRole("link", { name: "Deploy to Azure" });
  expect(deploy.getAttribute("href")).toBe(
    `https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fpolystartup%2Fdispand%2F${COMMIT}%2Fdeploy%2Frunner%2Fazure%2Fazuredeploy.json`,
  );
  expect(deploy.getAttribute("rel")).toBe("noreferrer");
  expect(deploy.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(screen.getByRole("link", { name: "More in its README" }).getAttribute("href")).toBe(
    `https://github.com/polystartup/dispand/blob/${COMMIT}/deploy/runner/azure/README.md`,
  );
  await user.click(screen.getByRole("radio", { name: "DigitalOcean" }));
  expect(screen.queryByRole("link", { name: /Deploy/ })).toBeNull();
  expect(screen.getByRole("link", { name: "More in its README" }).getAttribute("href")).toContain("/deploy/runner/digitalocean/README.md");
});

test("AddRunner › Google Cloud, Oracle Cloud and Linode set up the server's commit, with SSH from your addresses only", async () => {
  const user = await opened();
  const RAW = `https://raw.githubusercontent.com/polystartup/dispand/${COMMIT}/deploy/runner`;
  await user.click(screen.getByRole("radio", { name: "Google Cloud" }));
  expect(screen.getByRole("link", { name: "Open Cloud Shell" }).getAttribute("href")).toBe("https://console.cloud.google.com/?cloudshell=true");
  const gcloud = screen.getByLabelText("Commands to run in Cloud Shell").textContent;
  expect(gcloud).toContain(`curl -fsSL ${RAW}/cloud-init.sh | bash`);
  // Its own network, whose one rule lets SSH in from the given addresses; no service account.
  expect(gcloud).toContain("--rules=tcp:22 --source-ranges=<address>/32 --target-tags=dispand-runner");
  expect(gcloud).toContain("--network=dispand-runner --tags=dispand-runner --no-service-account --no-scopes");
  expect(screen.queryByRole("link", { name: /Deploy/ })).toBeNull();

  await user.click(screen.getByRole("radio", { name: "Oracle Cloud" }));
  const deploy = screen.getByRole("link", { name: "Deploy to Oracle Cloud" });
  expect(deploy.getAttribute("href")).toBe(
    `https://cloud.oracle.com/resourcemanager/stacks/create?zipUrl=https://github.com/polystartup/dispand/raw/${COMMIT}/deploy/runner/oracle/stack.zip`,
  );
  expect(deploy.getAttribute("rel")).toBe("noreferrer");
  expect(screen.getByLabelText("Runner image").textContent).toBe(IMAGE);
  expect(screen.getByLabelText(/^Or with the OCI CLI/).textContent).toContain(`\\"runner_image\\": \\"${IMAGE}\\"`);

  await user.click(screen.getByRole("radio", { name: "Linode" }));
  // Linode's form warns on another first line.
  expect(screen.getByLabelText("User data").textContent).toBe(`#!/bin/bash\nset -euo pipefail\ncurl -fsSL ${RAW}/cloud-init.sh | bash`);
  expect(screen.getByLabelText(/^Or with linode-cli/).textContent).toContain(`--rules.inbound_policy DROP`);
});

test("AddRunner › every setup file and README a target links to is in deploy/runner", async () => {
  const user = await opened();
  const files = new RegExp(`${COMMIT}/(deploy/runner/[\\w./-]+)`, "g");
  const seen = new Set<string>();
  for (const target of TARGETS) {
    await user.click(screen.getAllByRole("radio")[TARGETS.indexOf(target)]!);
    // In the commands, and in each link decoded: a deploy button's template URL is encoded in its own.
    const text = [document.body.innerHTML, ...screen.queryAllByRole("link").map((a) => decodeURIComponent(a.getAttribute("href")!))].join("\n");
    const paths = [...text.matchAll(files)].map((m) => m[1]!);
    expect(
      paths.some((path) => path.endsWith("README.md")),
      target,
    ).toBe(true);
    for (const path of paths) {
      seen.add(path);
      expect(existsSync(root + path), path).toBe(true);
    }
  }
  expect(seen).toContain("deploy/runner/azure/azuredeploy.json");
});

test("AddRunner › a Dispand no runner can reach says it needs HTTPS first, with the guide, and offers no step that can't work", async () => {
  fake.runners.setup.mockResolvedValue({ pairCommand: null, image: IMAGE, ref: COMMIT });
  fake.runners.list.mockResolvedValue([]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AddRunner onCancel={vi.fn()} onConnected={vi.fn()} />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "First, put Dispand on HTTPS" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Set up HTTPS" }).getAttribute("href")).toBe(
    `https://github.com/polystartup/dispand/blob/${COMMIT}/docs/user/self-hosting/reverse-proxy.md`,
  );
  expect(screen.queryByRole("radiogroup")).toBeNull();
  expect(screen.queryByLabelText("Pair command")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
});

test("AddRunner › the pair command copies", async () => {
  const user = await opened();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  await user.click(screen.getByRole("button", { name: "Copy Pair command" }));
  await waitFor(() => expect(copy).toHaveBeenLastCalledWith(`sudo ${PAIR}`));
});
