// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import type { Outputs } from "../../test/fake-api.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const downloadExport = vi.fn<typeof import("../../lib/export-file.ts").downloadExport>();
vi.mock("../../lib/export-file.ts", () => ({ downloadExport }));
const { fake } = await import("../../test/fake-api.ts");
const { createQueryClient } = await import("../../lib/query-client.ts");
const { MoveWorkspace } = await import("./MoveWorkspace.tsx");

const refused = (message: string, code = "FORBIDDEN") => Object.assign(new Error(message), { code });

type Plan = { changes: { key: "export.unnamed.removed"; values: { at: string } }[]; more: number; signUpAgain: number; shared: boolean };
/** The check's stream of one answer. */
const planned = async function* (plan: Plan | Error | Promise<Plan> = { changes: [], more: 0, signUpAgain: 0, shared: false }) {
  if (plan instanceof Error) throw plan;
  yield await plan;
};

const endsIn = (minutes: number) => new Date(Date.now() + minutes * 60_000);

beforeEach(() => {
  fake.organization.exportPlan.mockImplementation(async () => planned());
  fake.organization.confirmation.mockResolvedValue({ by: "password", confirmed: false });
  fake.organization.confirm.mockResolvedValue({ confirmed: true });
  fake.organization.readyWorkspace.mockResolvedValue({ until: new Date(Date.now() + 600_000), endsAt: endsIn(30), atWork: [] });
  fake.organization.workLeft.mockResolvedValue({ atWork: [], background: [] });
  fake.organization.cancelReadying.mockResolvedValue({ readying: false });
  fake.organization.importStatus.mockResolvedValue({ received: 0, room: 1, part: 1, refused: null });
  downloadExport.mockResolvedValue();
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const onLoad = vi.fn();
async function open(language: "en" | "fr" = "en") {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MoveWorkspace workspace={{ workspaceId: "w", name: "Engineering" }} onLoad={onLoad} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: language === "en" ? "Download an encrypted copy" : "Télécharger une copie chiffrée" }));
  return { user, dialog: within(screen.getByRole("dialog")) };
}
const fill = async ({ user, dialog }: Awaited<ReturnType<typeof open>>, passphrase = "twelve characters", again = passphrase) => {
  await user.type(await dialog.findByLabelText("Passphrase"), passphrase);
  await user.type(dialog.getByLabelText("Passphrase again"), again);
  await user.type(dialog.getByLabelText("Enter your password to continue"), "her password");
};

test("the dialog says what goes in and who is told, starts at its title, closes with Escape and gives the focus back", async () => {
  const { user, dialog } = await open();
  const title = dialog.getByRole("heading", { name: "Download an encrypted copy of Engineering" });
  await waitFor(() => expect(document.activeElement).toBe(title));
  expect(dialog.getByText(/^Everything goes in, keys and each person's private conversations, pages and memory included/)).toBeTruthy();
  expect(dialog.getByText("Whoever has the file and the passphrase can read all of it. Everyone in Engineering is told.")).toBeTruthy();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Download an encrypted copy" }));
});

test("the check comes first: what would change is listed, and nothing is chosen before it ends", async () => {
  let answer!: (plan: Plan) => void;
  fake.organization.exportPlan.mockResolvedValue(planned(new Promise((resolve) => (answer = resolve))));
  const { dialog } = await open();
  expect(dialog.getByRole("status").textContent).toBe("Checking that everything can go in…");
  expect(dialog.queryByRole("radio")).toBeNull();
  expect(dialog.queryByRole("button", { name: "Download" })).toBeNull();
  answer({ changes: [{ key: "export.unnamed.removed", values: { at: "fieldIds" } }], more: 2, signUpAgain: 2, shared: false });
  const list = await dialog.findByRole("list", { name: "3 things change in the file, not here:" });
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((i) => i.textContent),
  ).toEqual([expect.stringContaining("“fieldIds” is left out"), "And 2 more."]);
  // How many, never who or why.
  expect(
    dialog.getByText(
      "2 people have no sign-in in the copy: they will be invited, with their role, where it is loaded, and sign up with the same e-mail address.",
    ),
  ).toBeTruthy();
  expect(dialog.getByText("How everyone signs in goes in too: their passwords as hashes, never the passwords themselves.")).toBeTruthy();
  expect(dialog.getAllByRole("radio")).toHaveLength(2);
});

test("on an install several organizations share, there is only the export: no move to choose, and only the owner's own sign-in goes", async () => {
  fake.organization.exportPlan.mockImplementation(async () => planned({ changes: [], more: 0, signUpAgain: 2, shared: true }));
  const opened = await open();
  const { user, dialog } = opened;
  await fill(opened);
  expect(dialog.queryByRole("radio")).toBeNull();
  expect(dialog.queryByText(/^Move with this file/)).toBeNull();
  expect(
    dialog.getByText(
      "Only your own sign-in goes in: no one else's password or second factor. Everyone else is invited, with their role, where the copy is loaded.",
    ),
  ).toBeTruthy();
  expect(dialog.queryByText(/no sign-in in the copy|passwords as hashes/)).toBeNull();
  await user.click(dialog.getByRole("button", { name: "Download" }));
  await waitFor(() => expect(downloadExport).toHaveBeenCalledWith({ workspaceId: "w", purpose: "backup", passphrase: "twelve characters" }, expect.anything()));
  expect(fake.organization.readyWorkspace).not.toHaveBeenCalled();
});

test("nobody to sign up again: the dialog doesn't say it", async () => {
  const { dialog } = await open();
  expect(await dialog.findAllByRole("radio")).toHaveLength(2);
  expect(dialog.queryByText(/no sign-in in the copy/)).toBeNull();
});

test("what can't be exported is refused by its name, and checked again once it is fixed", async () => {
  fake.organization.exportPlan.mockResolvedValueOnce(planned(refused("The skill “reports” is too large.", "BAD_REQUEST")));
  const { user, dialog } = await open();
  expect((await dialog.findByRole("alert")).textContent).toBe("No copy can be made yet. The skill “reports” is too large.");
  expect(dialog.queryByRole("radio")).toBeNull();
  await user.click(dialog.getByRole("button", { name: "Check again" }));
  expect(await dialog.findAllByRole("radio")).toHaveLength(2);
});

test("a passphrase too short, or typed twice differently, is said and sends nothing", async () => {
  const opened = await open();
  const { user, dialog } = opened;
  await fill(opened, "short");
  await user.click(dialog.getByRole("button", { name: "Download" }));
  expect(dialog.getByRole("alert").textContent).toBe("Use at least 12 characters, or press Suggest one.");
  const first = dialog.getByLabelText("Passphrase");
  expect(first.getAttribute("aria-invalid")).toBe("true");
  const described = first
    .getAttribute("aria-describedby")!
    .split(" ")
    .map((id) => document.getElementById(id)!.textContent);
  expect(described[0]).toBe("Nobody can open the file without this passphrase, us included. If you lose it, the copy is lost.");
  await user.type(first, " no longer");
  expect(dialog.getByRole("alert").textContent).toBe("The two passphrases differ.");
  expect(fake.organization.confirm).not.toHaveBeenCalled();
  expect(downloadExport).not.toHaveBeenCalled();
});

test("Suggest one fills in five words, shown, to copy; each field hides and shows its own", async () => {
  const { user, dialog } = await open();
  await user.click(await dialog.findByRole("button", { name: "Suggest one" }));
  const [first, again] = [dialog.getByLabelText<HTMLInputElement>("Passphrase"), dialog.getByLabelText<HTMLInputElement>("Passphrase again")];
  expect(first.value).toMatch(/^([a-z]+ ){4}[a-z]+$/);
  expect([again.value, first.type, again.type]).toEqual([first.value, "text", "text"]);
  await user.click(dialog.getByRole("button", { name: "Copy" }));
  expect(await navigator.clipboard.readText()).toBe(first.value);
  expect(await dialog.findByText("Copied.")).toBeTruthy();
  await user.click(dialog.getByRole("button", { name: "Hide: Passphrase" }));
  expect([first.type, again.type]).toEqual(["password", "text"]);
});

test("the owner confirms their password, then the file downloads for what they chose", async () => {
  const opened = await open();
  const { user, dialog } = opened;
  await fill(opened);
  expect(dialog.getByRole<HTMLInputElement>("radio", { name: "Keep a backup: Engineering keeps working here." }).checked).toBe(true);
  await user.click(dialog.getByRole("radio", { name: "Move with this file: Engineering stops working here and stays read-only until you release it." }));
  await user.click(dialog.getByRole("button", { name: "Download" }));
  expect((await dialog.findByText(/The file is saved\. Engineering is now read-only here/)).getAttribute("role")).toBe("status");
  expect(fake.organization.confirm).toHaveBeenCalledWith({ password: "her password" }, expect.anything());
  // The check isn't run again meanwhile: the server makes or checks one copy at a time.
  expect(fake.organization.exportPlan).toHaveBeenCalledTimes(1);
  expect(downloadExport).toHaveBeenCalledWith({ workspaceId: "w", purpose: "move", passphrase: "twelve characters" }, expect.any(AbortSignal));
});

const JOB = { kind: "job", runId: "run_1", name: "Clerk" } as const;
/** The dialog, a move asked for while `atWork` is. */
async function moving(
  until: Date,
  atWork: (
    | { kind: "job"; runId?: string; name: string }
    | { kind: "session"; name: string; runner?: string }
    | { kind: "runner"; runnerId: string; name: string; why: "unknown" | "away" | "bare" }
    | { kind: "tool"; name: string }
    | { kind: "delivery"; count: number }
  )[],
  endsAt = endsIn(30),
) {
  fake.organization.readyWorkspace.mockResolvedValueOnce({ until, endsAt, atWork });
  const opened = await open();
  await fill(opened);
  await opened.user.click(opened.dialog.getByRole("radio", { name: /^Move with this file/ }));
  await opened.user.click(opened.dialog.getByRole("button", { name: "Download" }));
  return opened;
}

test("to move while something is at work, the dialog lists it and goes on by itself once it has ended", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => void vi.useRealTimers());
  const { dialog } = await moving(new Date(Date.now() + 600_000), [JOB, { kind: "tool", name: "Mail" }, { kind: "delivery", count: 2 }]);
  const list = await dialog.findByRole("list", { name: "Engineering gets ready to move. This is still at work:" });
  expect(document.activeElement).toBe(dialog.getByRole("heading", { name: /^Engineering gets ready to move/ }));
  const listed = () =>
    within(list)
      .getAllByRole("listitem")
      .map((i) => i.textContent);
  expect(listed()).toEqual(["A Job of Clerk", "A call of Mail", "2 notices on their way"]);
  expect(dialog.queryByRole("button", { name: "Wait" })).toBeNull();
  expect(downloadExport).not.toHaveBeenCalled();
  fake.organization.workLeft.mockResolvedValueOnce({ atWork: [JOB], background: [] }).mockResolvedValue({ atWork: [], background: [] });
  vi.advanceTimersByTime(5_000);
  await waitFor(() => expect(listed()).toEqual(["A Job of Clerk"]));
  vi.advanceTimersByTime(5_000);
  expect(await dialog.findByText(/The file is saved\. Engineering is now read-only here/)).toBeTruthy();
  expect(downloadExport).toHaveBeenCalledTimes(1);
  expect(fake.organization.cancelReadying).not.toHaveBeenCalled();
});

test("a confirmation that ran out during the wait is asked again, and the workspace stays getting ready meanwhile", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => void vi.useRealTimers());
  const { user, dialog } = await moving(new Date(Date.now() + 600_000), [JOB]);
  await dialog.findByText("A Job of Clerk");
  downloadExport.mockRejectedValueOnce(
    Object.assign(refused("Confirm it's you, then try again. A confirmation lasts five minutes."), { data: { key: "export.notConfirmed" } }),
  );
  vi.advanceTimersByTime(5_000);
  expect((await dialog.findByRole("alert")).textContent).toBe(
    "Your confirmation ran out while the workspace got ready. Confirm it's you again, then select Download. No new Job starts meanwhile.",
  );
  expect(fake.organization.cancelReadying).not.toHaveBeenCalled();
  vi.useRealTimers();
  await user.type(dialog.getByLabelText("Enter your password to continue"), "her password");
  await user.click(dialog.getByRole("button", { name: "Download" }));
  expect(await dialog.findByText(/The file is saved\. Engineering is now read-only here/)).toBeTruthy();
  expect(downloadExport).toHaveBeenCalledTimes(2);
  expect(fake.organization.cancelReadying).not.toHaveBeenCalled();
});

test("switching to a backup once the workspace gets ready to move lets new Jobs start again", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => void vi.useRealTimers());
  const { user, dialog } = await moving(new Date(Date.now() + 600_000), [JOB]);
  await dialog.findByText("A Job of Clerk");
  downloadExport.mockRejectedValueOnce(
    Object.assign(refused("Confirm it's you, then try again. A confirmation lasts five minutes."), { data: { key: "export.notConfirmed" } }),
  );
  vi.advanceTimersByTime(5_000);
  await dialog.findByRole("alert");
  vi.useRealTimers();
  const backup = dialog.getByRole<HTMLInputElement>("radio", { name: /^Keep a backup/ });
  // One the server didn't get is said, and the copy stays a move.
  fake.organization.cancelReadying.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await user.click(backup);
  await waitFor(() => expect(dialog.getAllByRole("alert").map((a) => a.textContent)).toContain("That didn't work. Try again."));
  expect(backup.checked).toBe(false);
  await user.click(backup);
  await waitFor(() => expect(backup.checked).toBe(true));
  expect(fake.organization.cancelReadying).toHaveBeenCalledTimes(2);
});

test("a cancel the server didn't get is said, and the move still waits until one is", async () => {
  const { user, dialog } = await moving(new Date(Date.now() + 600_000), [JOB]);
  await dialog.findByText("A Job of Clerk");
  fake.organization.cancelReadying.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await user.click(dialog.getByRole("button", { name: "Cancel move" }));
  expect((await dialog.findByRole("alert")).textContent).toBe("That didn't work. Try again.");
  expect(dialog.getByText("A Job of Clerk")).toBeTruthy();
  await user.click(dialog.getByRole("button", { name: "Cancel move" }));
  expect(await dialog.findByRole("button", { name: "Download" })).toBeTruthy();
  expect(fake.organization.cancelReadying).toHaveBeenCalledTimes(2);
});

test("once its time is up, the owner waits again, stops the Jobs, or cancels, which lets new Jobs start again", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => void vi.useRealTimers());
  const { user, dialog } = await moving(new Date(Date.now() - 1), [JOB]);
  await dialog.findByText("A Job of Clerk");
  fake.organization.workLeft.mockResolvedValue({ atWork: [JOB], background: [] });
  vi.advanceTimersByTime(5_000);
  fake.organization.readyWorkspace.mockResolvedValueOnce({ until: endsIn(10), endsAt: endsIn(30), atWork: [JOB] });
  await user.click(await dialog.findByRole("button", { name: "Wait" }));
  await waitFor(() => expect(dialog.queryByRole("button", { name: "Wait" })).toBeNull());
  fake.organization.stopAtWork.mockResolvedValue({ stopped: 1 });
  await user.click(dialog.getByRole("button", { name: "Stop it" }));
  expect(fake.organization.stopAtWork).toHaveBeenCalledWith({ workspaceId: "w" });
  await user.click(dialog.getByRole("button", { name: "Cancel move" }));
  expect(await dialog.findByRole("button", { name: "Download" })).toBeTruthy();
  expect(fake.organization.cancelReadying).toHaveBeenCalledTimes(1);
  expect(downloadExport).not.toHaveBeenCalled();
});

test.each([
  ["still at work", [JOB]],
  ["nothing left", []],
] as const)("Wait, then Cancel move before it is answered: a late answer (%s) brings nothing back and gets ready no longer", async (_, atWork) => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => void vi.useRealTimers());
  const { user, dialog } = await moving(new Date(Date.now() - 1), [JOB]);
  await dialog.findByText("A Job of Clerk");
  fake.organization.workLeft.mockResolvedValue({ atWork: [JOB], background: [] });
  vi.advanceTimersByTime(5_000);
  let answer!: (ready: { until: Date; endsAt: Date; atWork: typeof atWork }) => void;
  fake.organization.readyWorkspace.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)) as never);
  await user.click(await dialog.findByRole("button", { name: "Wait" }));
  await user.click(dialog.getByRole("button", { name: "Cancel move" }));
  expect(await dialog.findByRole("button", { name: "Download" })).toBeTruthy();
  answer({ until: endsIn(10), endsAt: endsIn(30), atWork });
  // Nothing in the page changes: waitFor asks again on its interval, a real one.
  vi.useRealTimers();
  // The server may have taken it after the cancel: it is cancelled again.
  await waitFor(() => expect(fake.organization.cancelReadying).toHaveBeenCalledTimes(2));
  expect(dialog.queryByText("A Job of Clerk")).toBeNull();
  expect(dialog.getByRole("button", { name: "Download" })).toBeTruthy();
  expect(downloadExport).not.toHaveBeenCalled();
});

test("sessions are listed with their runner, and Stop them ends them, which says what they will say", async () => {
  const { user, dialog } = await moving(new Date(Date.now() - 1), [
    { kind: "session", name: "Clerk", runner: "Laptop" },
    { kind: "session", name: "Clerk" },
    { kind: "session", name: "", runner: "Laptop" },
  ]);
  const list = await dialog.findByRole("list");
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((i) => i.textContent),
  ).toEqual(["A session of Clerk, on Laptop", "A session of Clerk, run by Dispand", "A session on Laptop"]);
  fake.organization.stopAtWork.mockResolvedValue({ stopped: 1 });
  await user.click(dialog.getByRole("button", { name: "Stop them" }));
  expect(fake.organization.stopAtWork).toHaveBeenCalledWith({ workspaceId: "w" });
});

test("a runner that keeps the move waiting is named with what to do, and marked gone once the owner read what that does", async () => {
  const { user, dialog } = await moving(endsIn(10), [
    { kind: "runner", runnerId: "r1", name: "Laptop", why: "unknown" },
    { kind: "runner", runnerId: "r2", name: "Old box", why: "away" },
    { kind: "runner", runnerId: "r3", name: "Mac", why: "bare" },
  ]);
  expect(await dialog.findByText(/^Waiting for Laptop to connect/)).toBeTruthy();
  expect(dialog.getByText(/^Old box is offline/)).toBeTruthy();
  expect(
    dialog.getByText("Mac runs sessions without containers, so Dispand can't make sure what they started has ended. Mark it gone to move without it."),
  ).toBeTruthy();
  // Nothing here that Stop could end.
  expect(dialog.queryByRole("button", { name: /^Stop/ })).toBeNull();
  await user.click(dialog.getByRole("button", { name: "Mark Old box gone" }));
  expect(document.activeElement).toBe(dialog.getByRole("heading", { name: "Mark Old box gone?" }));
  expect(
    dialog.getByText(
      "This revokes the runner: it must be paired again to be used. It doesn't end anything still running on that machine, and Dispand takes nothing more from it.",
    ),
  ).toBeTruthy();
  await user.click(dialog.getByRole("button", { name: "Keep it" }));
  expect(fake.organization.markRunnerGone).not.toHaveBeenCalled();
  await user.click(dialog.getByRole("button", { name: "Mark Old box gone" }));
  fake.organization.markRunnerGone.mockRejectedValueOnce(new Error("no")).mockResolvedValue({ revoked: true });
  await user.click(dialog.getByRole("button", { name: "Mark it gone" }));
  expect((await dialog.findByRole("alert")).textContent).toBe("It wasn't marked gone. Try again.");
  await user.click(dialog.getByRole("button", { name: "Mark it gone" }));
  expect(fake.organization.markRunnerGone).toHaveBeenLastCalledWith({ workspaceId: "w", runnerId: "r2" });
  expect(await dialog.findByText(/^Waiting for Laptop to connect/)).toBeTruthy();
});

test("the dialog shows the time left before getting ready ends by itself, and once it has, says so and starts over", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => void vi.useRealTimers());
  const { dialog } = await moving(endsIn(10), [JOB], new Date(Date.now() + 1_500));
  expect(await dialog.findByText("Getting ready ends by itself in 1 minute, and new Jobs start again then.")).toBeTruthy();
  fake.organization.workLeft.mockResolvedValue({ atWork: [JOB], background: [] });
  await new Promise((resolve) => setTimeout(resolve, 1_600));
  vi.advanceTimersByTime(5_000);
  expect((await dialog.findByText("Getting ready ended by itself, and new Jobs start again. Select Download to get ready again.")).getAttribute("role")).toBe(
    "status",
  );
  expect(dialog.getByRole("button", { name: "Download" })).toBeTruthy();
  expect(downloadExport).not.toHaveBeenCalled();
});

test("before a move starts, it says that every session ends, and names those that left something in the background", async () => {
  fake.organization.workLeft.mockResolvedValue({ atWork: [], background: [{ name: "Clerk", runner: "Laptop" }] });
  const { user, dialog } = await open();
  const ends = /^Getting ready ends every session/;
  await dialog.findAllByRole("radio");
  expect(dialog.queryByText(ends)).toBeNull();
  await user.click(dialog.getByRole("radio", { name: /^Move with this file/ }));
  expect(dialog.getByText(ends).textContent).toBe(
    "Getting ready ends every session, each chat's and each Job's: at once between turns or while it waits for an answer, otherwise as its turn ends. Conversations and questions stay, and go on in a new session with the next message or answer.",
  );
  const list = await dialog.findByRole("list", {
    name: "1 session may still have something running in the background, which gives no result once its session has ended:",
  });
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((i) => i.textContent),
  ).toEqual(["Clerk, on Laptop"]);
  expect(fake.organization.readyWorkspace).not.toHaveBeenCalled();
});

test("closing the dialog while it waits lets new Jobs start again", async () => {
  const { user, dialog } = await moving(new Date(Date.now() + 600_000), [JOB]);
  await dialog.findByText("A Job of Clerk");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(fake.organization.cancelReadying).toHaveBeenCalledWith({ workspaceId: "w" }));
});

test("closing the dialog while the owner confirms who they are, or while it starts getting ready, leaves the workspace working", async () => {
  let confirmed!: (value: { confirmed: boolean }) => void;
  fake.organization.confirm.mockReturnValueOnce(new Promise((resolve) => (confirmed = resolve)));
  const opened = await open();
  await fill(opened);
  await opened.user.click(opened.dialog.getByRole("radio", { name: /^Move with this file/ }));
  await opened.user.click(opened.dialog.getByRole("button", { name: "Download" }));
  await waitFor(() => expect(fake.organization.confirm).toHaveBeenCalled());
  await opened.user.keyboard("{Escape}");
  confirmed({ confirmed: true });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(fake.organization.readyWorkspace).not.toHaveBeenCalled();
  expect(downloadExport).not.toHaveBeenCalled();

  let ready!: (value: { until: Date; endsAt: Date; atWork: [] }) => void;
  fake.organization.readyWorkspace.mockReturnValueOnce(new Promise((resolve) => (ready = resolve)));
  cleanup();
  const again = await open();
  await fill(again);
  await again.user.click(again.dialog.getByRole("radio", { name: /^Move with this file/ }));
  await again.user.click(again.dialog.getByRole("button", { name: "Download" }));
  await waitFor(() => expect(fake.organization.readyWorkspace).toHaveBeenCalled());
  await again.user.keyboard("{Escape}");
  fake.organization.cancelReadying.mockClear();
  ready({ until: endsIn(10), endsAt: endsIn(30), atWork: [] });
  await waitFor(() => expect(fake.organization.cancelReadying).toHaveBeenCalledWith({ workspaceId: "w" }));
  expect(downloadExport).not.toHaveBeenCalled();
});

test("work that began since it was asked, which the hold refuses, is listed too", async () => {
  downloadExport.mockRejectedValueOnce(
    Object.assign(refused("Engineering is still at work.", "CONFLICT"), { data: { key: "workspace.atWork", atWork: [JOB] } }),
  );
  const { dialog } = await moving(new Date(), []);
  expect(await dialog.findByText("A Job of Clerk")).toBeTruthy();
});

test("a wrong password, a refusal and a download cut short are each said, and it can be tried again", async () => {
  const opened = await open();
  const { user, dialog } = opened;
  await fill(opened);
  const press = () => user.click(dialog.getByRole("button", { name: "Download" }));
  fake.organization.confirm.mockRejectedValueOnce(refused("That isn't your password. Try again."));
  await press();
  expect((await dialog.findByRole("alert")).textContent).toBe("That isn't your password. Try again.");
  expect(downloadExport).not.toHaveBeenCalled();
  fake.organization.confirmation.mockResolvedValue({ by: "password", confirmed: true });
  downloadExport.mockRejectedValueOnce(refused("Another copy is being made or checked.", "CONFLICT"));
  await press();
  await waitFor(() => expect(dialog.getByRole("alert").textContent).toBe("Another copy is being made or checked."));
  downloadExport.mockRejectedValueOnce(new TypeError("network error"));
  await press();
  await waitFor(() => expect(dialog.getByRole("alert").textContent).toBe("The download stopped before its end, and nothing was saved. Try again."));
  // Confirmed less than five minutes ago: not asked again.
  expect(dialog.queryByLabelText("Enter your password to continue")).toBeNull();
  await press();
  expect(await dialog.findByText(/The file is saved/)).toBeTruthy();
});

test("a download cut short by what changed since the check says it, as the check does", async () => {
  const opened = await open();
  await fill(opened);
  downloadExport.mockRejectedValueOnce(new TypeError("network error"));
  fake.organization.exportPlan.mockResolvedValueOnce(planned(refused("The file “logo.png” is missing.", "BAD_REQUEST")));
  await opened.user.click(opened.dialog.getByRole("button", { name: "Download" }));
  await waitFor(() => expect(opened.dialog.getByRole("alert").textContent).toBe("No copy can be made yet. The file “logo.png” is missing."));
});

test("someone with no password is told to sign in again, and can't download until then", async () => {
  fake.organization.confirmation.mockResolvedValue({ by: "signIn", confirmed: false });
  const { dialog } = await open();
  expect(await dialog.findByText(/^You sign in without a password here\./)).toBeTruthy();
  expect(dialog.getByRole<HTMLButtonElement>("button", { name: "Download" }).disabled).toBe(true);
});

test("closing the dialog leaves a download under way", async () => {
  let signal: AbortSignal | undefined;
  downloadExport.mockImplementation((_, given) => {
    signal = given;
    return new Promise(() => {});
  });
  const opened = await open();
  await fill(opened);
  await opened.user.click(opened.dialog.getByRole("button", { name: "Download" }));
  expect(await opened.dialog.findByText("Making the file. Keep this window open until it is saved.")).toBeTruthy();
  await opened.user.keyboard("{Escape}");
  expect(signal!.aborted).toBe(true);
});

test("the dialog speaks French", async () => {
  const { dialog } = await open("fr");
  expect(dialog.getByRole("heading", { name: "Télécharger une copie chiffrée de Engineering" })).toBeTruthy();
  expect(await dialog.findByRole("radio", { name: "Garder une sauvegarde : Engineering continue de fonctionner ici." })).toBeTruthy();
});

/** The row that loads a copy, once it knows whether the workspace takes one. */
async function loadRow(refused: Outputs["organization"]["importStatus"]["refused"], language: "en" | "fr" = "en") {
  fake.organization.importStatus.mockResolvedValue({ received: 0, room: 1, part: 1, refused });
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MoveWorkspace workspace={{ workspaceId: "w", name: "Engineering" }} onLoad={onLoad} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  const button = screen.getByRole<HTMLButtonElement>("button", { name: language === "en" ? "Load…" : "Charger…" });
  const described = () =>
    button
      .getAttribute("aria-describedby")!
      .split(" ")
      .map((id) => document.getElementById(id)!.textContent);
  await waitFor(() => expect(refused ? described().length > 1 && !described()[1]!.startsWith("Only into") : !button.disabled).toBe(true));
  return { button, described };
}

test("an empty workspace, or one moved away, takes a copy: Load… opens its page", async () => {
  const { button, described } = await loadRow(null);
  expect(described()).toEqual(["Load an encrypted copy", "Only into an empty workspace."]);
  await userEvent.setup().click(button);
  expect(onLoad).toHaveBeenCalledOnce();
});

test("a workspace that holds something takes none: Load… is disabled, and says why", async () => {
  const { button, described } = await loadRow({ key: "import.notEmpty" });
  expect(button.disabled).toBe(true);
  expect(described()).toEqual(["Load an encrypted copy", "This workspace already has tables or agents. Load a copy into an empty workspace."]);
  cleanup();
  const held = await loadRow({ key: "workspace.held", values: { workspace: "Engineering" } });
  expect(held.button.disabled).toBe(true);
  expect(held.described()[1]).toMatch(/^Engineering is being moved/);
});
