// @vitest-environment jsdom
import { existsSync } from "node:fs";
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

/** The sheet open on its setup steps: no runner yet. */
async function opened() {
  fake.runners.setup.mockResolvedValue({ pairCommand: PAIR, image: IMAGE, ref: COMMIT });
  fake.runners.create.mockResolvedValue({ runnerId: "r1", pairingCode: "PAIR1234", pairCommand: PAIR, image: IMAGE, ref: COMMIT });
  fake.runners.list.mockResolvedValue([]);
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AddRunner onCancel={vi.fn()} onConnected={vi.fn()} />
    </QueryClientProvider>,
  );
  await screen.findByRole("radiogroup", { name: "Where the runner goes" });
  return user;
}

/** Then named once the machine is up, which creates it and issues its code. */
async function added() {
  const user = await opened();
  await user.type(screen.getByLabelText("Runner name"), "Workstation");
  await user.click(screen.getByRole("button", { name: "Add the runner" }));
  await screen.findByLabelText("Pairing code");
  return user;
}

test("AddRunner › shows every target's steps before any runner or code exists, and issues the code only once the runner is named", async () => {
  const user = await opened();
  for (const target of TARGETS) await user.click(screen.getAllByRole("radio")[TARGETS.indexOf(target)]!);
  // Setting up a VM or a cloud stack takes a while: the code, which expires in 15 minutes, comes after.
  expect(fake.runners.create).not.toHaveBeenCalled();
  expect(screen.queryByLabelText("Pairing code")).toBeNull();
  expect(screen.queryByLabelText("Pair command")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  await user.type(screen.getByLabelText("Runner name"), "Workstation");
  await user.click(screen.getByRole("button", { name: "Add the runner" }));
  expect(await screen.findByLabelText("Pairing code")).toBeTruthy();
  expect(fake.runners.create.mock.calls[0]![0]).toEqual({ name: "Workstation" });
  expect(screen.getByRole("status").textContent).toBe("Waiting for the runner to come online…");
  // The steps stay where they were.
  expect(screen.getByRole("radiogroup", { name: "Where the runner goes" })).toBeTruthy();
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

test("AddRunner › shows the pairing code and the container pair command, never install.sh", async () => {
  const user = await added();
  expect(screen.getByLabelText("Pairing code").textContent).toBe("PAIR1234");
  // A VM's login user isn't in the docker group; a Compose host's is.
  expect(screen.getByLabelText("Pair command").textContent).toBe(`sudo ${PAIR}`);
  for (const target of ["Docker Compose", "AWS", "Azure", "Google Cloud", "Oracle Cloud", "DigitalOcean", "Linode", "Any Linux VM"]) {
    await user.click(screen.getByRole("radio", { name: target }));
    expect(screen.getByLabelText("Pair command").textContent).toBe(target === "Docker Compose" ? PAIR : `sudo ${PAIR}`);
    expect(document.body.textContent).not.toContain("install.sh");
    // The code is in its own field only: never in a command, a user data or a link.
    expect(document.body.textContent?.split("PAIR1234")).toHaveLength(2);
    for (const a of screen.queryAllByRole("link")) expect(a.getAttribute("href")).not.toMatch(/PAIR1234|dispand\.test/);
  }
  expect(screen.queryByRole("checkbox")).toBeNull();
});

test("AddRunner › names the runner image built from the server's commit, on every target", async () => {
  const user = await opened();
  expect(screen.getByText(IMAGE)).toBeTruthy();
  // No VM image until a release carries one.
  expect(TARGETS).toEqual(["vm", "compose", "aws", "azure", "gcp", "oracle", "digitalocean", "linode"]);
  await user.click(screen.getByRole("radio", { name: "Any Linux VM" }));
  // The setup files of the server's commit, never main: a later change to main doesn't reach the machine.
  expect(screen.getByLabelText("Command to run on the VM").textContent).toBe(
    `curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/${COMMIT}/deploy/runner/cloud-init.sh | sudo env DISPAND_RUNNER_IMAGE=${IMAGE} bash`,
  );
  expect(screen.getByLabelText("User data").textContent).toContain(`| DISPAND_RUNNER_IMAGE=${IMAGE} bash`);
  await user.click(screen.getByRole("radio", { name: "Docker Compose" }));
  expect(screen.getByLabelText("Commands to run in a new folder").textContent).toContain(`" ${IMAGE} > .env`);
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
  expect(gcloud).toContain(`curl -fsSL ${RAW}/cloud-init.sh | DISPAND_RUNNER_IMAGE=${IMAGE} bash`);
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
  expect(screen.getByLabelText("User data").textContent).toBe(
    `#!/bin/bash\nset -euo pipefail\ncurl -fsSL ${RAW}/cloud-init.sh | DISPAND_RUNNER_IMAGE=${IMAGE} bash`,
  );
  expect(screen.getByLabelText(/^Or with linode-cli/).textContent).toContain(`--rules.inbound_policy DROP`);
});

test("AddRunner › every setup file and README a target links to is in deploy/runner", async () => {
  const user = await opened();
  // The repository, by path: jsdom replaces the URL class node:fs knows.
  const root = fileURLToPath(import.meta.url).replace(/apps\/web\/src\/.*$/, "");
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

test("AddRunner › the code and the pair command copy", async () => {
  const user = await added();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  await user.click(screen.getByRole("button", { name: "Copy Pairing code" }));
  await waitFor(() => expect(copy).toHaveBeenLastCalledWith("PAIR1234"));
  await user.click(screen.getByRole("button", { name: "Copy Pair command" }));
  await waitFor(() => expect(copy).toHaveBeenLastCalledWith(`sudo ${PAIR}`));
});
