// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const downloadExport = vi.fn<typeof import("../../lib/export-file.ts").downloadExport>();
vi.mock("../../lib/export-file.ts", () => ({ downloadExport }));
const { fake } = await import("../../test/fake-api.ts");
const { createQueryClient } = await import("../../lib/query-client.ts");
const { MoveWorkspace } = await import("./MoveWorkspace.tsx");

const refused = (message: string, code = "FORBIDDEN") => Object.assign(new Error(message), { code });

type Plan = { changes: { key: "export.unnamed.removed"; values: { at: string } }[]; more: number };
/** The check's stream of one answer. */
const planned = async function* (plan: Plan | Error | Promise<Plan> = { changes: [], more: 0 }) {
  if (plan instanceof Error) throw plan;
  yield await plan;
};

beforeEach(() => {
  fake.organization.exportPlan.mockImplementation(async () => planned());
  fake.organization.confirmation.mockResolvedValue({ by: "password", confirmed: false });
  fake.organization.confirm.mockResolvedValue({ confirmed: true });
  fake.organization.readyWorkspace.mockResolvedValue({ until: new Date(Date.now() + 600_000), atWork: [] });
  fake.organization.cancelReadying.mockResolvedValue({ readying: false });
  downloadExport.mockResolvedValue();
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

async function open(language: "en" | "fr" = "en") {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MoveWorkspace workspace={{ workspaceId: "w", name: "Engineering" }} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button"));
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
  expect(dialog.getByText(/^Everything goes in, passwords, keys and each person's private conversations/)).toBeTruthy();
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
  answer({ changes: [{ key: "export.unnamed.removed", values: { at: "fieldIds" } }], more: 2 });
  const list = await dialog.findByRole("list", { name: "3 things change in the file, not here:" });
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((i) => i.textContent),
  ).toEqual([expect.stringContaining("“fieldIds” is left out"), "And 2 more."]);
  expect(dialog.getAllByRole("radio")).toHaveLength(2);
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
  atWork: ({ kind: "job"; runId?: string; name: string } | { kind: "tool"; name: string } | { kind: "delivery"; count: number })[],
) {
  fake.organization.readyWorkspace.mockResolvedValueOnce({ until, atWork });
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
  expect(dialog.queryByRole("button", { name: "Keep waiting" })).toBeNull();
  expect(downloadExport).not.toHaveBeenCalled();
  fake.organization.workLeft.mockResolvedValueOnce({ atWork: [JOB] }).mockResolvedValue({ atWork: [] });
  vi.advanceTimersByTime(5_000);
  await waitFor(() => expect(listed()).toEqual(["A Job of Clerk"]));
  vi.advanceTimersByTime(5_000);
  expect(await dialog.findByText(/The file is saved\. Engineering is now read-only here/)).toBeTruthy();
  expect(downloadExport).toHaveBeenCalledTimes(1);
  expect(fake.organization.cancelReadying).not.toHaveBeenCalled();
});

test("once its time is up, the owner waits again, stops the Jobs, or cancels, which lets new Jobs start again", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => void vi.useRealTimers());
  const { user, dialog } = await moving(new Date(Date.now() - 1), [JOB]);
  await dialog.findByText("A Job of Clerk");
  fake.organization.workLeft.mockResolvedValue({ atWork: [JOB] });
  vi.advanceTimersByTime(5_000);
  fake.organization.readyWorkspace.mockResolvedValueOnce({ until: new Date(Date.now() + 600_000), atWork: [JOB] });
  await user.click(await dialog.findByRole("button", { name: "Keep waiting" }));
  await waitFor(() => expect(dialog.queryByRole("button", { name: "Keep waiting" })).toBeNull());
  fake.organization.stopAtWork.mockResolvedValue({ stopped: 1 });
  await user.click(dialog.getByRole("button", { name: "Stop the Job" }));
  expect(fake.organization.stopAtWork).toHaveBeenCalledWith({ workspaceId: "w" });
  await user.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(await dialog.findByRole("button", { name: "Download" })).toBeTruthy();
  expect(fake.organization.cancelReadying).toHaveBeenCalledTimes(1);
  expect(downloadExport).not.toHaveBeenCalled();
});

test("closing the dialog while it waits lets new Jobs start again", async () => {
  const { user, dialog } = await moving(new Date(Date.now() + 600_000), [JOB]);
  await dialog.findByText("A Job of Clerk");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(fake.organization.cancelReadying).toHaveBeenCalledWith({ workspaceId: "w" }));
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
