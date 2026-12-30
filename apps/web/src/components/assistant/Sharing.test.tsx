// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { ORPCError } from "@orpc/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake, idleStream } = await import("../../test/fake-api.ts");
const { cliHarness, cloudHarness, runnerRow, runRow } = await import("../../test/fixtures.ts");
vi.mock("@tanstack/react-router", () => ({ retainSearchParams: () => () => ({}), useNavigate: () => vi.fn() }));
const { WhoReads, WhoWillRead } = await import("./Sharing.tsx");
const { useSharing } = await import("../../lib/sharing.ts");
const { createI18n } = await import("../../lib/i18n.ts");
const { createQueryClient } = await import("../../lib/query-client.ts");
const { WorkspaceScope } = await import("../../lib/workspace.tsx");
type Outputs = import("../../test/fake-api.ts").Outputs;
type Conversation = NonNullable<Outputs["runs"]["access"]["conversation"]>;
type Reads = NonNullable<Extract<Outputs["runs"]["get"], { privateReads?: unknown }>["privateReads"]>;

/** What the server holds: a request of its version changes it, any other only reads it. */
let server: { shared: boolean; version: number };
const answer = async (ask: { version: number }, shared: boolean) => {
  if (ask.version === server.version && server.shared !== shared) server = { shared, version: server.version + 1 };
  return { ...server };
};
const told = (given: Partial<Conversation> = {}) =>
  fake.runs.access.mockImplementation(async () => ({
    workspaceId: "w_1",
    managersOnly: false,
    canManage: true,
    canStop: true,
    canContinueWait: true,
    takesContext: false,
    canAddContext: false,
    onSubscription: false,
    unreadContext: [],
    startedBy: null,
    acknowledged: null,
    canAcknowledge: false,
    rerun: { of: null, by: null, can: false },
    conversation: { id: "run_1", workspaceId: "w_1", ...server, mine: true, person: "Ada", ...given },
  }));
type Runners = NonNullable<Extract<Outputs["runs"]["get"], { runners?: unknown }>["runners"]>;
const read = (privateReads: Reads, runners: Runners = { ranOn: [], next: null }) =>
  fake.runs.get.mockResolvedValue({ run: {}, steps: [], messages: [], questions: [], queue: [], privateReads, runners } as never);
const NOTHING: Reads = { conversations: 0, memory: false, triggers: false, agents: false, before: false, accounts: [] };

beforeEach(() => {
  server = { shared: false, version: 4 };
  told();
  read(NOTHING);
  fake.runs.stream.mockImplementation(idleStream);
  fake.runs.share.mockImplementation((ask) => answer(ask, true));
  fake.runs.unshare.mockImplementation((ask) => answer(ask, false));
  fake.harnesses.list.mockResolvedValue([cloudHarness({ id: "cloud" }), cliHarness({ id: "cli", runnerId: "runner_1" })]);
  fake.runners.list.mockResolvedValue([runnerRow({ name: "Workshop" })]);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

function mount(page = <WhoReads runId="run_1" agent="Quill" />, lng: "en" | "fr" = "en") {
  render(
    <I18nextProvider i18n={createI18n(lng)}>
      {/* The page has another workspace open: the dialog names the conversation's. */}
      <WorkspaceScope
        workspaces={[
          { organizationId: "o", workspaceId: "w_2", name: "Atelier Sud", role: "member", permissions: permissionsAt("member") },
          { organizationId: "o", workspaceId: "w_1", name: "Atelier Nord", role: "member", permissions: permissionsAt("member") },
        ]}
        w="w_2"
      >
        <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>{page}</QueryClientProvider>
      </WorkspaceScope>
    </I18nextProvider>,
  );
  return userEvent.setup();
}
const PRIVATE = "Private. Choose who can read this conversation";
const SHARED = "Shared with the workspace. Choose who can read this conversation";
const label = (name: string) => screen.findByRole("button", { name });
async function open(name = PRIVATE) {
  const user = mount();
  await user.click(await label(name));
  const dialog = within(await screen.findByRole("dialog"));
  if (name === PRIVATE) await waitFor(() => expect(dialog.getByRole<HTMLButtonElement>("button", { name: "Share with the workspace" }).disabled).toBe(false));
  return { user, dialog };
}
const lines = (dialog: ReturnType<typeof within>) => dialog.getAllByRole("listitem").map((li: HTMLElement) => li.textContent);
const ALWAYS = [
  "the whole conversation, from your first message, and everything that comes next",
  "its files",
  "its proposals and your answers",
  "what it asked other agents, and what they did",
];

test("its person shares it from the line under its title, sends the link, and stops, each told once the server confirms", async () => {
  const { user, dialog } = await open();
  // Its title takes the focus, not a button: the first Enter can't share.
  expect(document.activeElement).toBe(dialog.getByRole("heading", { name: "Only you can read this conversation" }));
  expect(dialog.getByText("If you share it, everyone who can open Atelier Nord can read:")).toBeTruthy();
  expect(lines(dialog)).toEqual(ALWAYS);

  let confirm!: () => void;
  fake.runs.share.mockImplementationOnce(async (ask) => {
    await new Promise<void>((resolve) => (confirm = resolve));
    return answer(ask, true);
  });
  await user.click(dialog.getByRole("button", { name: "Share with the workspace" }));
  expect((await dialog.findByRole<HTMLButtonElement>("button", { name: "Sharing…" })).disabled).toBe(true);
  expect(screen.getByText("Private")).toBeTruthy();
  expect(fake.runs.share.mock.calls.map(([ask]) => ask)).toEqual([{ runId: "run_1", version: 4 }]);
  confirm();

  const title = await dialog.findByRole("heading", { name: "Everyone in Atelier Nord can read this conversation" });
  await waitFor(() => expect(document.activeElement).toBe(title));
  expect(screen.getByText("Shared with the workspace")).toBeTruthy();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await user.click(dialog.getByRole("button", { name: "Copy link" }));
  expect((await dialog.findByText("Link copied")).closest('[role="status"]')).toBeTruthy();
  expect(copy).toHaveBeenCalledWith("http://localhost:3000/assistant?run=run_1&w=w_1");

  await user.click(dialog.getByRole("button", { name: "Stop sharing" }));
  expect(await dialog.findByRole("heading", { name: "Only you can read this conversation" })).toBeTruthy();
  expect(fake.runs.unshare.mock.calls.map(([ask]) => ask)).toEqual([{ runId: "run_1", version: 5 }]);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(await label(PRIVATE));
});

test("a private trigger's Job is its person's own but nobody shares it: the line says Private and offers no Share", async () => {
  told({ canShare: false });
  mount();
  expect(await screen.findByText("Private")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

test("a chat that read its person's private triggers says so before it is shared", async () => {
  read({ ...NOTHING, triggers: true });
  const { dialog } = await open();
  expect(lines(dialog)).toEqual([...ALWAYS, "what it read of your private triggers"]);
});

test("what it read of its person's others is named with its count, and only when it read some", async () => {
  read({ conversations: 2, memory: true, triggers: false, agents: false, before: true, accounts: [] });
  const { dialog } = await open();
  expect(lines(dialog)).toEqual([
    ...ALWAYS,
    "what it quoted from 2 of your other private conversations with Quill",
    "what it may have quoted from your other private conversations",
    "what it quoted from your private memory with Quill",
  ]);
});

test("nobody shares before they saw what it read: the button waits for it, and says when it can't be read", async () => {
  fake.runs.get.mockRejectedValue(new Error("offline"));
  const user = mount();
  await user.click(await label(PRIVATE));
  const dialog = within(await screen.findByRole("dialog"));
  expect((await dialog.findByRole("alert")).textContent).toBe("Couldn't share this conversation. It is still private.");
  read({ ...NOTHING, conversations: 1 });
  await user.click(dialog.getByRole("button", { name: "Share with the workspace" }));
  expect(await dialog.findByText("what it quoted from one of your other private conversations with Quill")).toBeTruthy();
  expect(fake.runs.share).not.toHaveBeenCalled();
  await user.click(dialog.getByRole("button", { name: "Share with the workspace" }));
  await waitFor(() => expect(fake.runs.share).toHaveBeenCalledTimes(1));
});

test("a refusal says why, as the server words it, and which state still holds; the button works again; offline, nothing is sent", async () => {
  const { user, dialog } = await open();
  const why = "This conversation used Notes, which not everyone in the workspace can open, so it can't be shared.";
  fake.runs.share.mockRejectedValueOnce(new ORPCError("CONFLICT", { message: why }));
  await user.click(dialog.getByRole("button", { name: "Share with the workspace" }));
  expect((await dialog.findByRole("alert")).textContent).toBe(why);
  expect(screen.getByText("Private")).toBeTruthy();

  const offline = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await user.click(dialog.getByRole("button", { name: "Share with the workspace" }));
  expect((await dialog.findByRole("alert")).textContent).toBe("Couldn't share this conversation. It is still private.");
  expect(fake.runs.share).toHaveBeenCalledTimes(1);
  offline.mockRestore();

  await user.click(dialog.getByRole("button", { name: "Share with the workspace" }));
  await user.click(await dialog.findByRole("button", { name: "Stop sharing" }));
  expect(await dialog.findByRole("heading", { name: "Only you can read this conversation" })).toBeTruthy();
});

test("with no answer no state is shown, whatever a reading says: the same request is sent again, and its answer is the state", async () => {
  const { user, dialog } = await open();
  // It was shared, and its answer was lost.
  fake.runs.share.mockImplementationOnce(async (ask) => {
    await answer(ask, true);
    throw new TypeError("Failed to fetch");
  });
  await user.click(dialog.getByRole("button", { name: "Share with the workspace" }));
  const unknown = "No answer came back. Try again to know whether this conversation is shared.";
  expect((await dialog.findByRole("alert")).textContent).toBe(unknown);
  const reads = fake.runs.access.mock.calls.length;
  await waitFor(() => expect(fake.runs.access.mock.calls.length).toBeGreaterThan(reads), { timeout: 5000 });
  expect(screen.queryByText("Private")).toBeNull();
  expect(screen.queryByText("Shared with the workspace")).toBeNull();
  // Closed, it still says so, and opens again to the same button; a refusal leaves it unknown.
  await user.keyboard("{Escape}");
  await user.click(await label(unknown));
  const again = within(await screen.findByRole("dialog"));
  const button = () => again.findByRole("button", { name: "Share with the workspace" });
  await waitFor(async () => expect((await button()).hasAttribute("disabled")).toBe(false));
  fake.runs.share.mockRejectedValueOnce(new ORPCError("TOO_MANY_REQUESTS", { status: 429 }));
  await user.click(await button());
  expect((await again.findByRole("alert")).textContent).toBe(unknown);
  await user.click(await button());
  expect(await again.findByRole("heading", { name: "Everyone in Atelier Nord can read this conversation" })).toBeTruthy();
  expect(fake.runs.share.mock.calls.map(([ask]) => ask.version)).toEqual([4, 4, 4]);
  expect(server).toEqual({ shared: true, version: 5 });
  expect(screen.getByText("Shared with the workspace")).toBeTruthy();
}, 15_000);

test("a conversation counts as private only while that is known: not while a share is on its way, nor once its answer is lost", async () => {
  const Told = () => <output>{useSharing("run_1").isPrivate ? "private" : "unsaid"}</output>;
  const user = mount(
    <>
      <WhoReads runId="run_1" agent="Quill" />
      <Told />
    </>,
  );
  const told = () => document.querySelector("output")!.textContent;
  await label(PRIVATE);
  expect(told()).toBe("private");
  await user.click(await label(PRIVATE));
  const share = () => within(screen.getByRole("dialog")).findByRole("button", { name: "Share with the workspace" });
  await waitFor(async () => expect((await share()).hasAttribute("disabled")).toBe(false));
  // Refused, it still is.
  fake.runs.share.mockRejectedValueOnce(new ORPCError("FORBIDDEN"));
  await user.click(await share());
  await screen.findByRole("alert");
  expect(told()).toBe("private");
  let drop = () => {};
  fake.runs.share.mockImplementationOnce(() => new Promise((_, reject) => (drop = () => reject(new TypeError("Failed to fetch")))));
  await user.click(await share());
  await waitFor(() => expect(told()).toBe("unsaid"));
  drop();
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("No answer came back"));
  expect(told()).toBe("unsaid");
});

test("a share refused as the conversation became unshareable keeps saying why, with no way to ask again", async () => {
  const { user, dialog } = await open();
  const why = "This conversation used a restricted item, so it can't be shared.";
  fake.runs.share.mockImplementationOnce(async () => {
    told({ canShare: false });
    throw new ORPCError("CONFLICT", { message: why });
  });
  await user.click(dialog.getByRole("button", { name: "Share with the workspace" }));
  expect((await dialog.findByRole("alert")).textContent).toBe(why);
  // The next reading says it can't be shared: the dialog stays, its alert too, and its button is off.
  const reads = fake.runs.access.mock.calls.length;
  await waitFor(() => expect(fake.runs.access.mock.calls.length).toBeGreaterThan(reads), { timeout: 5000 });
  expect(dialog.getByRole("alert").textContent).toBe(why);
  expect(dialog.getByRole("button", { name: "Share with the workspace" }).hasAttribute("disabled")).toBe(true);
});

test("a stop whose answer was lost says so too, and one refused leaves it shared", async () => {
  server = { shared: true, version: 5 };
  const { user, dialog } = await open(SHARED);
  // A refusal the server words for nobody: its own words.
  fake.runs.unshare.mockRejectedValueOnce(new ORPCError("TOO_MANY_REQUESTS", { status: 429 })).mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await user.click(dialog.getByRole("button", { name: "Stop sharing" }));
  expect((await dialog.findByRole("alert")).textContent).toBe("Couldn't stop sharing. Everyone in the workspace can still read it.");
  await user.click(dialog.getByRole("button", { name: "Stop sharing" }));
  await waitFor(() => expect(dialog.getByRole("alert").textContent).toMatch(/^No answer came back/));
  expect(screen.queryByText("Shared with the workspace")).toBeNull();
  await user.click(dialog.getByRole("button", { name: "Stop sharing" }));
  expect(await dialog.findByRole("heading", { name: "Only you can read this conversation" })).toBeTruthy();
  expect(server).toEqual({ shared: false, version: 6 });
});

test("closing the dialog lets the change go on", async () => {
  const { user, dialog } = await open();
  let confirm!: () => void;
  fake.runs.share.mockImplementationOnce(async (ask) => {
    await new Promise<void>((resolve) => (confirm = resolve));
    return answer(ask, true);
  });
  await user.click(dialog.getByRole("button", { name: "Share with the workspace" }));
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => confirm());
  expect(await label(SHARED)).toBeTruthy();
});

test("where the browser refuses the clipboard, the link is there to copy by hand, selected", async () => {
  server = { shared: true, version: 5 };
  const { user, dialog } = await open(SHARED);
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("refused"));
  await user.click(dialog.getByRole("button", { name: "Copy link" }));
  const field = await dialog.findByRole<HTMLInputElement>("textbox", { name: "Link to this conversation" });
  expect(document.activeElement).toBe(field);
  expect([field.selectionStart, field.selectionEnd]).toEqual([0, field.value.length]);
});

test("nothing is said before it is known, and whoever may not change it reads plain text", async () => {
  let known!: (value: Outputs["runs"]["access"]) => void;
  const page = (given: Partial<Conversation>): Outputs["runs"]["access"] => ({
    workspaceId: "w_1",
    managersOnly: false,
    canManage: false,
    canStop: false,
    canContinueWait: false,
    takesContext: false,
    canAddContext: false,
    onSubscription: false,
    unreadContext: [],
    startedBy: null,
    acknowledged: null,
    canAcknowledge: false,
    rerun: { of: null, by: null, can: false },
    conversation: { id: "run_1", workspaceId: "w_1", shared: true, version: 1, mine: false, person: "Nadia Berger", ...given },
  });
  fake.runs.access.mockReturnValueOnce(new Promise((resolve) => (known = resolve)) as never);
  mount();
  expect(screen.queryByText(/Private|Shared/)).toBeNull();
  act(() => known(page({})));
  expect(await screen.findByText("Shared by Nadia Berger")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();

  for (const [given, said] of [
    [{ person: null }, "Shared by a former member"],
    // A Job the conversation consulted: it follows that conversation, and changes nothing.
    [{ id: "run_0", mine: true, shared: false }, "Private"],
    [{ id: "run_0", mine: true }, "Shared with the workspace"],
  ] as const) {
    cleanup();
    fake.runs.access.mockResolvedValue(page(given));
    mount();
    expect(await screen.findByText(said)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  }
});

test("a conversation whose content was removed can't be shared any more, but one shared before can be stopped", async () => {
  fake.runs.stream.mockImplementation((async (_input: unknown, { signal }: { signal: AbortSignal }) =>
    (async function* () {
      const run = runRow({ id: "run_1", contentRemovedAt: new Date() });
      yield { type: "snapshot", run, steps: [], messages: [], questions: [], queue: [] };
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
    })()) as never);
  server = { shared: true, version: 1 };
  const { user, dialog } = await open(SHARED);
  await user.click(dialog.getByRole("button", { name: "Stop sharing" }));
  await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
  expect(screen.getByText("Private")).toBeTruthy();
  expect(server).toEqual({ shared: false, version: 2 });
});

test("an empty conversation says who will read it, and on a runner which machine keeps a copy and who can reach it there", async () => {
  const who = "Only you can read this conversation until you share it. Everyone sees what it changes in the workspace.";
  const says = async (harnessId: string, text: string) => {
    mount(<WhoWillRead harnessId={harnessId} />);
    await waitFor(() => expect(screen.getByText(/^Only you can read/).textContent).toBe(text));
    cleanup();
  };
  await says("cloud", `${who} `);
  await says("cli", `${who} It runs on Workshop: that machine keeps a copy.`);
  fake.runners.list.mockResolvedValue([runnerRow({ name: "Workshop", kind: "bare" })]);
  await says("cli", `${who} It runs on Workshop: that machine keeps a copy. Anyone who chats with an agent on Workshop can have it read that copy.`);
});

test("the dialog names the machines it ran on, and the next one only when that is another", async () => {
  const workshop = { id: "runner_1", name: "Workshop", bare: true };
  const attic = { id: "runner_2", name: "Attic", bare: false };
  const reach = "Anyone who chats with an agent on Workshop can have it read that copy.";
  for (const [ranOn, next, says] of [
    [[workshop], workshop, `It runs on Workshop: that machine keeps a copy. ${reach}`],
    [[workshop], null, `It ran on Workshop: that machine still has a copy. ${reach}`],
    [[attic, workshop], null, `It ran on Attic and Workshop: those machines still have a copy. ${reach}`],
    [[attic], workshop, `It ran on Attic: that machine still has a copy. Next, it will run on Workshop: that machine will keep a copy. ${reach}`],
    [[attic, workshop], workshop, `It ran on Attic: that machine still has a copy. It runs on Workshop: that machine keeps a copy. ${reach}`],
    [[], workshop, `Next, it will run on Workshop: that machine will keep a copy. ${reach}`],
  ] as const) {
    read(NOTHING, { ranOn: [...ranOn], next });
    const { dialog } = await open();
    expect(await dialog.findByText(says)).toBeTruthy();
    cleanup();
  }
  read(NOTHING);
  const { dialog } = await open();
  expect(dialog.queryByText(/ copy/)).toBeNull();
});

test("in French", async () => {
  read({ conversations: 2, memory: true, triggers: false, agents: false, before: false, accounts: [] });
  const user = mount(undefined, "fr");
  await user.click(await label("Privée. Choisir qui peut lire cette conversation"));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByRole("heading", { name: "Personne d’autre que vous ne peut lire cette conversation" })).toBeTruthy();
  expect(await dialog.findByText("ce qu’elle a cité de 2 de vos autres conversations privées avec Quill")).toBeTruthy();
  await user.click(dialog.getByRole("button", { name: "Partager avec l’espace de travail" }));
  expect(await dialog.findByRole("heading", { name: "Tout le monde dans Atelier Nord peut lire cette conversation" })).toBeTruthy();
});

test.each([
  [
    "en",
    PRIVATE,
    "This chat used your private Gmail account. Once shared, everyone in the workspace reads what it brought back, and it stops using your account.",
  ],
  [
    "fr",
    /^Privée/,
    "Cette conversation a utilisé votre compte Gmail privé. Une fois partagée, tout l’espace de travail lit ce qu’elle a rapporté, et elle n’utilise plus votre compte.",
  ],
] as const)("sharing a chat that used its person's private account says so first, and not of one that didn't (%s)", async (lng, name, said) => {
  read({ ...NOTHING, accounts: ["Gmail"] });
  await mount(undefined, lng).click(await screen.findByRole("button", { name }));
  expect(await screen.findByText(said)).toBeTruthy();
  cleanup();
  read(NOTHING);
  await mount(undefined, lng).click(await screen.findByRole("button", { name }));
  await waitFor(() => expect(fake.runs.get).toHaveBeenCalledTimes(2));
  expect(screen.queryByText(said)).toBeNull();
});
