// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { runnerRow } = await import("../../test/fixtures.ts");
const { HarnessSheet } = await import("./HarnessSheet.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const harness = { id: "harness_1", type: "cli", name: "Claude", kind: "claude-code", runnerId: "runner_1", permissionMode: "bypassPermissions" };

test("HarnessSheet › the bypass hint follows the runner's kind: its container's config, the bare install's, or both", () => {
  fake.harnesses.models.mockResolvedValue([]);
  for (const [kind, shown, hidden] of [
    ["container", "/var/lib/dispand-runner/.config/dispand-runner/config.json", "~/.config"],
    ["bare", "~/.config/dispand-runner/config.json", "/var/lib/dispand-runner"],
    ["unknown", "installed with install.sh, in ~/.config/dispand-runner/config.json", null],
  ] as const) {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <HarnessSheet harness={harness as never} runners={[runnerRow({ kind })]} onClose={() => {}} onSaved={() => {}} />
      </QueryClientProvider>,
    );
    const hint = screen.getByText(/set allowBypass to true/).textContent!;
    expect(hint).toContain(shown);
    if (hidden) expect(hint).not.toContain(hidden);
    if (kind === "unknown") expect(hint).toContain("in a container, in /var/lib/dispand-runner/.config/dispand-runner/config.json");
    cleanup();
  }
});
