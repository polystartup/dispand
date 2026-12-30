// @vitest-environment jsdom
import { cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("./api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
const { renderWorkspaceRouter, workspaceB } = await import("../test/workspace-router.tsx");
const { usePendingQuestionsStream } = await import("../components/shell/NotificationsBell.tsx");
const { useCan } = await import("./can.ts");
type Permission = import("./workspace.tsx").Permission;

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

/** A stream the test feeds with what the server pushes: the count and the permissions the person holds now. */
function streamed() {
  const buffer: Permission[][] = [];
  let wake: (() => void) | undefined;
  fake.questions.stream.mockImplementation(async (_i, options) =>
    (async function* () {
      const signal = options!.signal!;
      while (!signal.aborted) {
        while (buffer.length > 0) yield { count: 0, permissions: buffer.shift()! };
        await new Promise<void>((resolve) => {
          wake = resolve;
          signal.addEventListener("abort", () => resolve());
        });
      }
    })(),
  );
  return (permissions: Permission[]) => {
    buffer.push(permissions);
    wake?.();
  };
}

function Page() {
  usePendingQuestionsStream();
  return <p data-testid="plugins">{useCan("plugins") ? "can install" : "can't install"}</p>;
}

test("a page open in a member's tab follows a team's change of what they may do, without a reload", async () => {
  fake.questions.list.mockResolvedValue([]);
  fake.questions.count.mockResolvedValue({ count: 0 });
  fake.questions.pageRequests.mockResolvedValue([]);
  const push = streamed();
  await renderWorkspaceRouter([workspaceB], "/", Page);
  expect(screen.getByTestId("plugins").textContent).toBe("can't install");
  push(["plugins"]);
  await waitFor(() => expect(screen.getByTestId("plugins").textContent).toBe("can install"));
  push([]);
  await waitFor(() => expect(screen.getByTestId("plugins").textContent).toBe("can't install"));
  // The stream stayed open throughout: following a change doesn't reconnect it.
  expect(fake.questions.stream).toHaveBeenCalledTimes(1);
});
