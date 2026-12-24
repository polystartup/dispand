// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { HeldNotice } = await import("./HeldNotice.tsx");
const { renderWorkspaceRouter, workspaceA } = await import("../../test/workspace-router.tsx");

const GOING = { held: false, automationsHeldAt: null, automationsHeldBy: null, waiting: null };

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("a held workspace's page says so at its top, in the page's language; any other's says nothing", async () => {
  fake.workspace.held.mockResolvedValue({ ...GOING, held: true });
  await renderWorkspaceRouter([workspaceA], "/", HeldNotice);
  expect((await screen.findByRole("status")).textContent).toBe(
    `${workspaceA.name} is paused for a few minutes. Running Jobs are finishing: you can still answer their questions or stop them. You can read everything else, but not change it.`,
  );
  cleanup();
  await renderWorkspaceRouter([workspaceA], "/", () => (
    <I18nextProvider i18n={createI18n("fr")}>
      <HeldNotice />
    </I18nextProvider>
  ));
  expect((await screen.findByRole("status")).textContent).toBe(
    `${workspaceA.name} est en pause pour quelques minutes. Les Jobs en cours se terminent : vous pouvez encore répondre à leurs questions ou les arrêter. Vous pouvez lire tout le reste, mais pas le modifier.`,
  );
  cleanup();
  fake.workspace.held.mockClear().mockResolvedValue(GOING);
  await renderWorkspaceRouter([workspaceA], "/", HeldNotice);
  await waitFor(() => expect(fake.workspace.held).toHaveBeenCalled());
  expect(screen.queryByRole("status")).toBeNull();
});
