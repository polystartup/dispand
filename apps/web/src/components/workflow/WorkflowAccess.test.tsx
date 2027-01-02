// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { createQueryClient } from "../../lib/query-client.ts";
import { ItemAccess } from "../access/ItemAccess.tsx";
import { extraOf } from "../access/KindNotes.tsx";
import type { AccessApi, AccessPreview, AccessRefusal, AccessState } from "../access/types.ts";

vi.mock("@tanstack/react-router", () => ({ Link: (props: { children?: React.ReactNode }) => <a>{props.children}</a> }));

const workflow = { kind: "workflow" as const, id: "wf_1" };
const state = (given: Partial<AccessState> = {}): AccessState => ({
  version: "v1",
  name: "Month-end close",
  owner: { userId: "ana", name: "Ana Diaz" },
  access: "workspace",
  settings: ["private", "workspace"],
  gives: "edit",
  grants: [],
  manage: true,
  you: "ana",
  workspace: "Acme Operations",
  ...given,
});
const refusal: AccessRefusal = {
  people: { names: ["Ben Okafor"], others: 0 },
  missing: [{ userId: "ben" }],
  items: [{ kind: "agent", id: "agent_1", name: "Ledger", manage: true, manager: null }],
  restricted: 0,
  fit: { access: "private", grants: [] },
};

/** The access procedures, the workflow's check refused while `refuse` says so; the agent's (a refusal's other item) passes. */
function fakeApi(now: AccessState, refuse: (change: { access: string; with?: unknown }) => boolean = () => false) {
  return {
    get: vi.fn<AccessApi["get"]>(async (item) => (item.kind === "agent" ? state({ name: "Ledger", access: "private" }) : now)),
    directory: vi.fn<AccessApi["directory"]>(),
    preview: vi.fn<AccessApi["preview"]>(async (change) => ({
      items: [change, ...(change.with ? [change.with] : [])].map((c, i): AccessPreview => ({
        kind: c.kind,
        id: c.id,
        version: `${c.id}-checked`,
        losing: { names: [], others: 0 },
        using: { names: [], restricted: 0 },
        stopChanging: 0,
        selfLosesManage: false,
        privateTo: null,
        refused: i === 0 && refuse(change) ? refusal : null,
        notes: {},
      })),
    })),
    set: vi.fn<AccessApi["set"]>().mockResolvedValue({ version: "v2" }),
  };
}

function show(calls: AccessApi) {
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ItemAccess item={workflow} calls={calls} extraOf={extraOf} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return userEvent.setup();
}

const choose = async (user: ReturnType<typeof userEvent.setup>, access: RegExp) => {
  await user.click(await screen.findByRole("button", { name: "Change" }));
  const dialog = await screen.findByRole("dialog", { name: "Who has access to Month-end close" });
  await user.click(within(dialog).getByRole("radio", { name: access }));
  return dialog;
};

afterEach(cleanup);

test("its owner makes a Workspace workflow Private: it says who keeps it and that earlier runs stay readable, and saves Private", async () => {
  const calls = fakeApi(state());
  const user = show(calls);
  expect(await screen.findByText("Who has access: Workspace")).toBeTruthy();
  const dialog = await choose(user, /^Private/);
  expect(within(dialog).queryByRole("radio", { name: /^Custom/ })).toBeNull();
  expect(await within(dialog).findByText(/^Only its owner will list, open, run and change it.*Runs it already started stay readable/)).toBeTruthy();
  const save = within(dialog).getByRole("button", { name: "Save access" });
  await waitFor(() => expect(save.getAttribute("aria-disabled")).toBe("false"));
  await user.click(save);
  await waitFor(() =>
    expect(calls.set).toHaveBeenCalledWith(expect.objectContaining({ kind: "workflow", id: "wf_1", access: "private", version: "wf_1-checked" })),
  );
});

test("its owner opens a Private workflow to the workspace: it says who will run and change it", async () => {
  const calls = fakeApi(state({ access: "private" }));
  const user = show(calls);
  expect(await screen.findByText("Who has access: Private")).toBeTruthy();
  const dialog = await choose(user, /^Workspace/);
  expect(
    await within(dialog).findByText(
      "Everyone in the workspace will list, run and change it, and read the runs it starts, but not a conversation someone starts from it.",
    ),
  ).toBeTruthy();
});

test("a Workspace workflow using its owner's private agent is refused as it is chosen, with its two ways out", async () => {
  const calls = fakeApi(state({ access: "private" }), (c) => c.access === "workspace" && !c.with);
  const user = show(calls);
  const dialog = await choose(user, /^Workspace/);
  const alert = await within(dialog).findByRole("alert");
  expect(within(alert).getByText("Some people who can use this workflow can’t open Ledger")).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Save access" }).getAttribute("aria-disabled")).toBe("true");
  // Keep it private: as it was.
  await user.click(within(alert).getByRole("button", { name: "Keep this workflow private" }));
  expect(within(dialog).getByRole<HTMLInputElement>("radio", { name: /^Private/ }).checked).toBe(true);
  // Or open the agent too: one save covers both.
  await user.click(within(dialog).getByRole("radio", { name: /^Workspace/ }));
  await user.click(await within(dialog).findByRole("button", { name: "Open Ledger to the workspace too" }));
  const other = await screen.findByRole("dialog", { name: "Who has access to Ledger" });
  const both = within(other).getByRole("button", { name: "Save access and the workflow" });
  await waitFor(() => expect(both.getAttribute("aria-disabled")).toBe("false"));
  await user.click(both);
  await waitFor(() =>
    expect(calls.set).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "workflow", access: "workspace", with: expect.objectContaining({ kind: "agent", access: "workspace" }) }),
    ),
  );
});

test("Custom, once its kind offers it: its owner and its list open it, each at their level, and only they read its runs from then on", async () => {
  const calls = fakeApi(state({ settings: ["private", "workspace", "custom"] }));
  const user = show(calls);
  const dialog = await choose(user, /^Custom/);
  expect(
    await within(dialog).findByText(
      "Its owner and the people and teams on its list will open it, each at their level, and only they read the runs it starts from then on. Runs it already started stay readable by everyone who could read them, without its name for those who can’t open it.",
    ),
  ).toBeTruthy();
});
