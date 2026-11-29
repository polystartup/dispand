// @vitest-environment jsdom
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

async function added() {
  fake.runners.create.mockResolvedValue({ runnerId: "r1", pairingCode: "PAIR1234", pairCommand: PAIR, image: IMAGE, ref: COMMIT });
  fake.runners.list.mockResolvedValue([]);
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AddRunner onCancel={vi.fn()} onConnected={vi.fn()} />
    </QueryClientProvider>,
  );
  await user.type(screen.getByLabelText("Runner name"), "Workstation");
  await user.click(screen.getByRole("button", { name: "Add the runner" }));
  await screen.findByRole("radiogroup", { name: "Where the runner goes" });
  return user;
}

test("AddRunner › shows the pairing code and the container pair command, never install.sh", async () => {
  const user = await added();
  expect(screen.getByLabelText("Pairing code").textContent).toBe("PAIR1234");
  // A VM's login user isn't in the docker group; a Compose host's is.
  expect(screen.getByLabelText("Pair command").textContent).toBe(`sudo ${PAIR}`);
  for (const target of ["Docker Compose", "AWS", "Azure", "DigitalOcean", "VM image", "Any Linux VM"]) {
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
  const user = await added();
  expect(screen.getByText(IMAGE)).toBeTruthy();
  expect(TARGETS).toHaveLength(6);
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
  await user.click(screen.getByRole("radio", { name: "VM image" }));
  expect(screen.getByLabelText("Cloud-init user data").textContent).toContain(`content: ${IMAGE}`);
});

test("AddRunner › Azure has a deploy button to its template, opened without a referrer; each target links its README", async () => {
  const user = await added();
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

test("AddRunner › the code and the pair command copy", async () => {
  const user = await added();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  await user.click(screen.getByRole("button", { name: "Copy Pairing code" }));
  await waitFor(() => expect(copy).toHaveBeenLastCalledWith("PAIR1234"));
  await user.click(screen.getByRole("button", { name: "Copy Pair command" }));
  await waitFor(() => expect(copy).toHaveBeenLastCalledWith(`sudo ${PAIR}`));
});
