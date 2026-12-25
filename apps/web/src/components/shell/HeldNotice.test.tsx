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

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("a held workspace's page says so at its top, in the page's language; any other's says nothing", async () => {
  fake.workspace.held.mockResolvedValue({ held: true, readying: false });
  await renderWorkspaceRouter([workspaceA], "/", HeldNotice);
  expect((await screen.findByRole("status")).textContent).toBe(
    `${workspaceA.name} is being moved. Work starts again in a few minutes. You can read everything, but not change anything.`,
  );
  cleanup();
  await renderWorkspaceRouter([workspaceA], "/", () => (
    <I18nextProvider i18n={createI18n("fr")}>
      <HeldNotice />
    </I18nextProvider>
  ));
  expect((await screen.findByRole("status")).textContent).toBe(
    `${workspaceA.name} est en cours de déplacement. Le travail reprend dans quelques minutes. Vous pouvez tout lire, mais rien modifier.`,
  );
  cleanup();
  fake.workspace.held.mockResolvedValue({ held: false, readying: true });
  await renderWorkspaceRouter([workspaceA], "/", HeldNotice);
  expect((await screen.findByRole("status")).textContent).toBe(`${workspaceA.name} is getting ready to be moved. New Jobs wait, and those at work go on.`);
  cleanup();
  fake.workspace.held.mockClear().mockResolvedValue({ held: false, readying: false });
  await renderWorkspaceRouter([workspaceA], "/", HeldNotice);
  await waitFor(() => expect(fake.workspace.held).toHaveBeenCalled());
  expect(screen.queryByRole("status")).toBeNull();
});
