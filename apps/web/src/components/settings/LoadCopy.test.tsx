// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Message } from "@dispand/domain";
import { createI18n } from "../../lib/i18n.ts";
import type { Done, Review } from "./LoadParts.tsx";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { createQueryClient } = await import("../../lib/query-client.ts");
const { LoadCopy } = await import("./LoadCopy.tsx");

const none = { listed: [], more: 0 };
const HERE = "https://dispand.example.com";
const review: Review = {
  ...{ ok: true, target: "empty", stopOldSide: false, turnNotificationsOn: 0, repairs: none, signInAgain: { tools: none, apps: none }, runners: none },
  from: { workspace: "Acme", address: HERE, purpose: "move" },
  to: { workspace: "Engineering", address: HERE },
  counts: { tables: 2, rows: 1204, files: 1, agents: 3 },
  accounts: { rule: "alone", accounts: 0, invitations: { listed: [], more: 0 } },
};
const done: Done = {
  ...{ ok: true, workspaceId: "w", stopOldSide: false, turnNotificationsOn: 0 },
  ...{ counts: {}, repairs: none, people: none, tokens: none, signInAgain: { tools: none, apps: none, people: none, subscriptions: none }, runners: none },
};
const runner = (id: string, name: string, over: Partial<Done["runners"]["listed"][number]> = {}) => ({
  ...{ id, name, reconnects: false, again: false, command: "dispand-runner move" },
  ...over,
});
/** A check's or a load's stream of one answer. */
const answers = async function* <T>(answer: T) {
  yield await answer;
};
const refused = (key: Message["key"], values?: Message["values"]) =>
  Object.assign(new Error("The server's words."), { code: key === "import.offset" ? "CONFLICT" : "BAD_REQUEST", data: { key, values } });
const reviewed = (over: Partial<Review>) => fake.organization.importReview.mockImplementation(async () => answers({ ...review, ...over }) as never);
const loaded = (over: Partial<Done>) => fake.organization.importRun.mockImplementation(async () => answers({ ...done, ...over }) as never);
const refusing = (...said: Message[]) => fake.organization.importReview.mockImplementation(async () => answers({ ok: false, refused: said }) as never);

/** What the server has of the upload. */
let received = 0;
const PART = 30;
const copy = (name = "acme.dispand", text = `age-encryption.org/v1\n${"x".repeat(78)}`) => new File([text], name, { lastModified: 1 });

beforeEach(() => {
  received = 0;
  localStorage.clear();
  fake.organization.confirmation.mockResolvedValue({ by: "password", confirmed: false });
  fake.organization.confirm.mockResolvedValue({ confirmed: true });
  fake.organization.importStatus.mockImplementation(async () => ({ received, room: 1000, part: PART, refused: null }));
  fake.organization.importPart.mockImplementation(async ({ offset, part }) => ({ received: (received = offset + part.size) }));
  fake.organization.importDiscard.mockImplementation(async () => ({ received: (received = 0) }));
  fake.runners.list.mockResolvedValue([]);
  reviewed({});
  loaded({});
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

const onLoaded = vi.fn();
function open(language: "en" | "fr" = "en") {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <LoadCopy workspace={{ workspaceId: "w", name: "Engineering" }} onLoaded={onLoaded} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return userEvent.setup();
}
type User = ReturnType<typeof userEvent.setup>;
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const PASSPHRASE = "Enter the passphrase this copy was made with.";
const PASSWORD = "Enter your password to continue";
async function choose(user: User, file = copy()) {
  await user.upload(screen.getByLabelText(/^The encrypted copy/), file);
  await user.click(button("Continue"));
}
async function begin(user: User, file = copy()) {
  await choose(user, file);
  await user.type(await screen.findByLabelText(PASSPHRASE), "five random words");
  await user.type(await screen.findByLabelText(PASSWORD), "her password");
  await user.click(button("Continue"));
}
const focusedOn = (name: string) => waitFor(() => expect(document.activeElement?.textContent).toBe(name));
const offsets = () => fake.organization.importPart.mock.calls.map(([{ offset }]) => offset);
const linesOf = (name: string) =>
  within(screen.getByRole("list", { name }))
    .getAllByRole("listitem")
    .map((l) => l.textContent);

test("six steps in order: the current one is marked, announced politely and takes the focus as it opens", async () => {
  const user = open();
  const steps = within(screen.getAllByRole("list")[0]!).getAllByRole("listitem");
  expect(steps.map((s) => within(s).getByRole("heading").textContent)).toEqual([
    ...["1.Choose a file", "2.Passphrase", "3.Upload", "4.Check", "5.Review", "6.Load"],
  ]);
  expect(steps[0]!.getAttribute("aria-current")).toBe("step");
  expect(screen.getByRole("status").textContent).toBe("Step 1 of 6: Choose a file");
  expect(button("Continue").disabled).toBe(true);
  await choose(user);
  await focusedOn("2.Passphrase");
  expect(screen.getByText("Step 2 of 6: Passphrase").getAttribute("role")).toBe("status");
  expect(steps[1]!.getAttribute("aria-current")).toBe("step");
  expect(screen.getByText("acme.dispand, 100 B")).toBeTruthy();
});

test("a file that isn't a copy is refused before a byte is sent, and another is chosen in its place", async () => {
  const user = open();
  await choose(user, copy("notes.txt", "Some notes"));
  expect((await screen.findByRole("alert")).textContent).toBe("This file isn't an encrypted Dispand copy.");
  await focusedOn("This file isn't an encrypted Dispand copy.");
  expect(fake.organization.importStatus).not.toHaveBeenCalled();
  await choose(user);
  await focusedOn("2.Passphrase");
});

test("the passphrase shows and hides, a wrong password is said there, and a wrong passphrase comes back to its step", async () => {
  const user = open();
  await choose(user);
  const field = await screen.findByLabelText<HTMLInputElement>(PASSPHRASE);
  await user.type(field, "five random words");
  await user.click(button("Show the passphrase"));
  expect(field.type).toBe("text");
  await user.click(button("Hide the passphrase"));
  expect(field.type).toBe("password");
  fake.organization.confirm.mockRejectedValueOnce(Object.assign(new Error("That isn't your password. Try again."), { code: "FORBIDDEN" }));
  await user.type(await screen.findByLabelText(PASSWORD), "not hers");
  await user.click(button("Continue"));
  expect((await screen.findByRole("alert")).textContent).toBe("That isn't your password. Try again.");
  expect(fake.organization.importPart).not.toHaveBeenCalled();

  fake.organization.importReview.mockRejectedValueOnce(refused("archive.wrongPassphrase"));
  fake.organization.confirmation.mockResolvedValue({ by: "password", confirmed: true });
  await user.click(button("Continue"));
  await focusedOn("That passphrase doesn't open this copy.");
  const again = screen.getByLabelText<HTMLInputElement>(PASSPHRASE);
  expect(again.getAttribute("aria-invalid")).toBe("true");
  // What was sent stays: only the passphrase is asked again.
  const sent = offsets().length;
  await user.clear(again);
  await user.type(again, "the right words");
  await waitFor(() => expect(button("Continue").disabled).toBe(false));
  await user.click(button("Continue"));
  await focusedOn("5.Review");
  expect(offsets()).toHaveLength(sent);
  expect(fake.organization.importReview.mock.lastCall![0]).toEqual({ workspaceId: "w", passphrase: "the right words" });
});

test("the file goes in parts; one whose answer was lost isn't sent twice, and a dropped connection goes on from where the server is", async () => {
  const user = open();
  let calls = 0;
  fake.organization.importPart.mockImplementation(async ({ offset, part }) => {
    calls++;
    if (calls === 2) {
      // It arrived, but the answer didn't.
      received = offset + part.size;
      throw new TypeError("Failed to fetch");
    }
    if (calls === 3) throw new TypeError("Failed to fetch");
    return { received: (received = offset + part.size) };
  });
  await begin(user);
  expect(await screen.findByText("The connection dropped. Trying again…")).toBeTruthy();
  await waitFor(() => expect(document.activeElement?.textContent).toBe("5.Review"), { timeout: 8000 });
  expect(offsets()).toEqual([0, 30, 60, 60, 90]);
  expect(received).toBe(100);
});

test("after a reload the same file goes on from where it stopped, and another one starts again", async () => {
  // Left halfway.
  fake.organization.importPart.mockImplementationOnce(async () => ({ received: (received = 30) })).mockImplementationOnce(() => new Promise(() => {}));
  await begin(open());
  await waitFor(() => expect(offsets()).toEqual([0, 30]));
  expect(screen.getByRole("progressbar", { name: "Upload of the copy" }).getAttribute("value")).toBe("30");
  expect(screen.getByText("30 B of 100 B sent")).toBeTruthy();
  cleanup();
  fake.organization.importPart.mockClear();
  const user = open();
  expect(screen.getByText("The upload of acme.dispand stopped before its end. Choose the same file to go on from there.")).toBeTruthy();
  await begin(user);
  await focusedOn("5.Review");
  expect(offsets()).toEqual([30, 60, 90]);
  expect(fake.organization.importDiscard).not.toHaveBeenCalled();
  cleanup();
  fake.organization.importPart.mockClear();
  await begin(open(), copy("other.dispand"));
  await focusedOn("5.Review");
  expect(fake.organization.importDiscard).toHaveBeenCalledOnce();
  expect(offsets()).toEqual([0, 30, 60, 90]);
});

test("a confirmation that ran out while the file was sent is asked again, and nothing is sent twice", async () => {
  fake.organization.importReview.mockRejectedValueOnce(refused("export.notConfirmed"));
  const user = open();
  await begin(user);
  await focusedOn("Confirm it's you again");
  expect(screen.getByRole("alert").textContent).toContain("Confirm it's you, then try again. A confirmation lasts five minutes.");
  await user.type(await screen.findByLabelText(PASSWORD), "her password");
  await user.click(button("Continue"));
  await focusedOn("5.Review");
  expect(offsets()).toEqual([0, 30, 60, 90]);
});

test.each<[string, Message, string, boolean]>([
  ["a newer format", { key: "archive.newer", values: { format: 2, known: 1 } }, "Update this install", true],
  ["damage", { key: "archive.damaged" }, "This copy is damaged", false],
  ["no room", { key: "import.noRoom", values: { room: 3 } }, "Not enough room on this install", true],
  ["a limit", { key: "import.filesLimit", values: { files: 9, left: 2 } }, "This copy is over a limit", true],
  ["something else than a copy", { key: "archive.container" }, "This file isn't an encrypted Dispand copy.", false],
])("a check refused for %s says so, with the focus on it", async (_, said, title, again) => {
  refusing(said);
  const user = open();
  await begin(user);
  await focusedOn(title);
  expect(within(screen.getByRole("alert")).getByRole("heading").textContent).toBe(title);
  expect(!!screen.queryByRole("button", { name: "Try again" })).toBe(again);
  expect(screen.queryByRole("button", { name: "Load" })).toBeNull();
  // Another file, or the same downloaded again, starts from its beginning.
  await user.click(button("Choose another file"));
  await focusedOn("1.Choose a file");
  await begin(user);
  expect(fake.organization.importDiscard).toHaveBeenCalledOnce();
});

test("a workspace that takes no copy is said before anything is sent", async () => {
  fake.organization.importStatus.mockResolvedValue({ received: 0, room: 1, part: PART, refused: { key: "import.notEmpty" } });
  await begin(open());
  await focusedOn("This workspace can't take the copy");
  expect(fake.organization.importPart).not.toHaveBeenCalled();
});

test("the review of a backup from another address: what to stop first, what arrives, what to do again, who comes, and what changes", async () => {
  const names = Array.from({ length: 7 }, (_, i) => `tool ${i + 1}`);
  reviewed({
    stopOldSide: true,
    from: { workspace: "Acme", address: "https://old.example.com", purpose: "backup" },
    counts: {
      ...review.counts,
      triggers: 1,
      pages: 1,
      ownPages: 2,
      privateMemories: 1,
      jobs: 5000,
      audit: 9,
      calls: 2,
      decisions: 1,
      budgets: 2,
      invitations: 1,
    },
    signInAgain: { tools: { listed: names, more: 2 }, apps: { listed: ["Claude"], more: 0 } },
    runners: {
      listed: [
        { name: "Office machine", reconnects: false, command: "dispand-runner pair --server https://dispand.example.com" },
        { name: "Laptop", reconnects: false, command: null },
      ],
      more: 0,
    },
    accounts: {
      rule: "shared",
      invitations: { listed: ["bob@example.com"], more: 0 },
      held: { conversations: 2, memories: 1, pages: 1 },
    },
    repairs: { listed: [{ key: "import.repair.webhook", values: { name: "New lead" } }], more: 0 },
  });
  const user = open();
  await begin(user);
  await focusedOn("5.Review");
  const step = screen.getByRole("heading", { name: "Review" }).closest("li")!;
  const words = step.textContent;
  // A backup says first what to stop.
  expect(words.indexOf("This copy was made while Acme kept working. Stop it on the old install first, or both will run the same triggers and schedules.")).toBe(
    "5.Review".length,
  );
  expect(within(step).getByText("https://old.example.com")).toBeTruthy();
  expect(within(step).getByText(HERE)).toBeTruthy();
  expect(linesOf("Arrives working")).toEqual([
    ...["2 tables, with 1,204 rows and 1 file", "3 agents", "1 trigger or schedule, on or off as it was", "3 pages", "1 memory"],
    ...["5,000 conversations and Jobs", "9 rows of the Audit", "2 model calls in Spending", "1 permission", "2 budgets and limits"],
  ]);
  expect(linesOf("Sign in again here")).toEqual(names.slice(0, 5).map((n) => `${n}: sign in again`));
  await user.click(button("and 5 more"));
  expect(linesOf("Sign in again here").slice(5)).toEqual(["tool 6: sign in again", "tool 7: sign in again", "Claude: connect it again", "and 2 more"]);
  expect(document.activeElement?.textContent).toBe("tool 6: sign in again");
  expect(words).toContain("Run this on Office machine:dispand-runner pair --server https://dispand.example.com");
  expect(words).toContain("Laptop: this install has no https address a runner can reach.");
  await user.click(button("Copy the command for Office machine"));
  expect(await navigator.clipboard.readText()).toBe("dispand-runner pair --server https://dispand.example.com");
  expect(await screen.findByText("Copied.")).toBeTruthy();
  expect(words).toContain(
    "Invited, with a link you send:bob@example.comTheir schedules, and their triggers that start by themselves, stay off until they accept. Their chats and buttons work.",
  );
  // Whether anyone has an account here is said of nobody.
  expect(words).not.toMatch(/already here|complete account/i);
  expect(words).toContain("1 invitation was still pending: you get a new link to send.");
  expect(words).toContain("4 private items wait until their person accepts their invitation.");
  expect(linesOf("What changes as it is loaded")).toEqual([expect.stringContaining("“New lead” is already used on this install")]);
});

test("the review of a move to the same address: runners reconnect by themselves, and accounts come whole", async () => {
  reviewed({
    runners: { listed: [{ name: "Office machine", reconnects: true, command: null }], more: 0 },
    accounts: { rule: "alone", accounts: 1, invitations: { listed: [], more: 0 } },
  });
  await begin(open());
  await focusedOn("5.Review");
  expect(screen.getByText("They reconnect by themselves:")).toBeTruthy();
  expect(screen.getByText("Office machine")).toBeTruthy();
  // A provider's sign-in other than Google's may stay behind: the review promises only the password, and says where the rest is named.
  const account =
    "1 complete account: a password works as before. Someone who signed in with a provider may have to sign in with it again: once it is loaded, What is left to do names them.";
  expect(within(screen.getByRole("region", { name: "People" })).getByText(account)).toBeTruthy();
  expect(screen.getByRole("region", { name: "People" }).textContent).toBe(`People${account}`);
  expect(screen.queryByText(/kept working/)).toBeNull();
});

test("on an install that holds nothing else, whoever comes without a sign-in is said to be invited, never Only you", async () => {
  reviewed({ accounts: { rule: "alone", accounts: 0, invitations: { listed: ["zoe@example.com"], more: 0 } } });
  await begin(open());
  await focusedOn("5.Review");
  const people = within(screen.getByRole("region", { name: "People" }));
  expect(people.getByText("Invited, with a link you send:")).toBeTruthy();
  expect(people.getByText("zoe@example.com")).toBeTruthy();
  expect(people.queryByText("Only you.")).toBeNull();
});

test("Load asks who the owner is, says what it replaces, then loads and lists what is left to do", async () => {
  reviewed({
    ...{ target: "moved", from: { workspace: "Acme", address: "https://old.example.com", purpose: "backup" } },
    accounts: { rule: "shared", invitations: { listed: ["bob@example.com"], more: 0 }, held: { conversations: 3, memories: 1, pages: 1 } },
  });
  loaded({
    ...{ stopOldSide: true, turnNotificationsOn: 2 },
    signInAgain: {
      ...{ tools: { listed: ["Calendar"], more: 0 }, apps: { listed: ["Claude"], more: 0 } },
      people: { listed: [{ person: "Mia", provider: "Microsoft" }], more: 0 },
      subscriptions: { listed: [{ person: "Kim", harness: "codex" }], more: 0 },
    },
    runners: { listed: [runner("r1", "Office machine")], more: 0 },
    people: {
      listed: [
        {
          name: "Bob Example",
          email: "bob@example.com",
          is: "invited",
          link: `${HERE}/invitation#abc`,
          emailed: false,
          held: { conversations: 2, memories: 1, pages: 1 },
        },
        {
          name: "Ann",
          email: "ann@example.com",
          is: "invited",
          link: `${HERE}/invitation#def`,
          emailed: true,
          held: { conversations: 0, memories: 0, pages: 0 },
        },
        { name: "Eve", email: "eve@example.com", is: "left", held: { conversations: 1, memories: 0, pages: 0 } },
        { name: "Kim", email: "kim@example.com", is: "complete" },
      ],
      more: 0,
    },
    tokens: { listed: [{ person: "Kim", name: "Monthly report" }], more: 0 },
    repairs: { listed: [{ key: "import.repair.runner", values: { name: "Laptop" } }], more: 0 },
  });
  const user = open();
  await begin(user);
  await focusedOn("5.Review");
  await user.click(button("Load"));
  const dialog = within(screen.getByRole("dialog", { name: "Load this copy into Engineering?" }));
  expect(dialog.getByText("What Engineering holds now is deleted, and the copy takes its place.")).toBeTruthy();
  expect(dialog.getByText("Loading a copy trusts what is in it. Load only a copy that you, or someone you trust, made.")).toBeTruthy();
  const load = dialog.getByRole<HTMLButtonElement>("button", { name: "Load" });
  expect(load.disabled).toBe(true);
  await user.type(await dialog.findByLabelText(PASSWORD), "her password");
  await user.click(load);
  await focusedOn("Acme has arrived");
  expect(onLoaded).toHaveBeenCalledOnce();
  expect(fake.organization.confirm).toHaveBeenLastCalledWith({ password: "her password" }, expect.anything());
  const words = screen.getByRole("region", { name: "Acme has arrived" }).textContent;
  for (const line of [
    "Agents on Office machine start working once you run its command there.",
    "Stop the old install first, or both will run the same triggers and schedules.",
    "Bob Example (bob@example.com): invitation not e-mailed. Send them the link.",
    "Ann (ann@example.com): invitation e-mailed.",
    "Kim: make the access token Monthly report again.",
    "Their schedules, and their triggers that start by themselves, stay off until they accept. Their chats and buttons work.",
    "Bob Example (bob@example.com): 4 private items waiting",
    "Eve (eve@example.com): 1 private item waiting",
    "Calendar: sign in again",
    "Claude: connect it again",
    "Mia: sign in with Microsoft again",
    "Kim: enroll the Codex subscription again",
    "Run this on Office machine:dispand-runner move",
    "Turn notifications on again in 2 browsers.",
    "The runner “Laptop” is already paired with another workspace",
    "Each person signs in once. At a new address, they also connect Claude or ChatGPT and allow notifications again.",
  ])
    expect(words).toContain(line);
  expect(words).not.toContain("Kim (kim@example.com)");
  await user.click(button("Copy link for Bob Example (bob@example.com)"));
  expect(await navigator.clipboard.readText()).toBe(`${HERE}/invitation#abc`);
  // It is loaded: the page offers nothing to go on with.
  expect(localStorage).toHaveLength(0);
});

test("a load whose connection ended says that all of it was loaded or nothing, and one refused says why", async () => {
  fake.organization.importRun.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  fake.organization.confirmation.mockResolvedValue({ by: "password", confirmed: true });
  const user = open();
  await choose(user);
  await user.type(await screen.findByLabelText(PASSPHRASE), "five random words");
  await waitFor(() => expect(button("Continue").disabled).toBe(false));
  await user.click(button("Continue"));
  await focusedOn("5.Review");
  const load = async () => {
    await user.click(button("Load"));
    const confirm = within(screen.getByRole("dialog")).getByRole<HTMLButtonElement>("button", { name: "Load" });
    await waitFor(() => expect(confirm.disabled).toBe(false));
    await user.click(confirm);
  };
  await load();
  await focusedOn("The connection ended while it was loading");
  expect(screen.getByRole("alert").textContent).toContain("Either everything was loaded or nothing was.");
  // Asked again, the file is checked first: the workspace may be another by now.
  await user.click(button("Try again"));
  await focusedOn("5.Review");
  fake.organization.importRun.mockRejectedValueOnce(refused("import.changed"));
  await load();
  await focusedOn("This workspace can't take the copy");
  expect(onLoaded).not.toHaveBeenCalled();
});

test("leaving the page ends what it waits for", async () => {
  let signal: AbortSignal | undefined;
  fake.organization.importReview.mockImplementation((_, options) => {
    signal = options!.signal;
    return new Promise(() => {});
  });
  await begin(open());
  expect(await screen.findByText("Checking the copy. A large one takes minutes. Nothing is loaded yet.")).toBeTruthy();
  cleanup();
  expect(signal!.aborted).toBe(true);
});

test("the page speaks French", async () => {
  const user = open("fr");
  expect(screen.getByRole("status").textContent).toBe("Étape 1 sur 6 : Choisir un fichier");
  await user.upload(screen.getByLabelText(/^La copie chiffrée/), copy());
  await user.click(button("Continuer"));
  expect(await screen.findByLabelText("Saisissez la phrase secrète avec laquelle cette copie a été faite.")).toBeTruthy();
});

/** Loads what `loaded` gives, to what is left to do. */
async function arrive(user: User) {
  await begin(user);
  await focusedOn("5.Review");
  await user.click(button("Load"));
  const dialog = within(screen.getByRole("dialog"));
  await user.type(await dialog.findByLabelText(/password|mot de passe/i), "her password");
  await user.click(dialog.getByRole("button", { name: "Load" }));
  await focusedOn("Acme has arrived");
}
const online = (...ids: string[]) => fake.runners.list.mockResolvedValue(ids.map((id) => ({ id, status: "online" })) as never);
const EVERYTHING = "Everything is running here as it was on the old install.";

test("everything is said to run only once nothing is left: each runner that waits is named, and is done as it connects", async () => {
  loaded({ runners: { listed: [runner("r1", "Office machine"), runner("r2", "Laptop")], more: 0 } });
  await arrive(open());
  expect(screen.getByText("Agents on Office machine and Laptop start working once you run each one's command there.")).toBeTruthy();
  expect(screen.queryByText(EVERYTHING)).toBeNull();
  // No reload, and no click: the page asks again by itself.
  online("r1");
  expect(await screen.findByText("Office machine is connected.", undefined, { timeout: 5000 })).toBeTruthy();
  expect(screen.getByText("Agents on Laptop start working once you run its command there.")).toBeTruthy();
  expect(screen.getAllByText("dispand-runner move")).toHaveLength(1);
  online("r1", "r2");
  expect(await screen.findByText(EVERYTHING, undefined, { timeout: 5000 })).toBeTruthy();
  expect(screen.getByText("Laptop is connected.")).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "What is left to do" })).toBeNull();
});

test("with nothing left to do, everything runs; with something that isn't a runner, it says that something is left", async () => {
  await arrive(open());
  expect(screen.getByText(EVERYTHING)).toBeTruthy();
  expect(fake.runners.list).not.toHaveBeenCalled();
  cleanup();
  received = 0;
  localStorage.clear();
  // One that another workspace here has is paired as another runner: no command brings this one's agents back.
  loaded({ runners: { listed: [runner("r1", "Laptop", { again: true, command: "dispand-runner pair" })], more: 0 } });
  await arrive(open());
  expect(screen.queryByText(EVERYTHING)).toBeNull();
  expect(screen.getByText("Some of it waits for you: what is left to do is below.")).toBeTruthy();
  cleanup();
  received = 0;
  localStorage.clear();
  // A subscription its person enrolls again, alone, is something left.
  loaded({ signInAgain: { ...done.signInAgain, subscriptions: { listed: [{ person: "Kim", harness: "claude-code" }], more: 0 } } });
  await arrive(open());
  expect(screen.queryByText(EVERYTHING)).toBeNull();
  expect(screen.getByText("Kim: enroll the Claude Code subscription again")).toBeTruthy();
});
