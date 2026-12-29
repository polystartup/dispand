// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { SaveButton, SaveStatus } from "./save.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// The live region, a polite one that is there before it has anything to say.
const live = () => document.querySelector("[aria-live=polite]")!;

const idle = { isPending: false, isSuccess: false, error: null, submittedAt: 0 };

test("SaveButton › spins and is disabled while it saves, and says so in a live region", () => {
  render(<SaveButton mutation={{ ...idle, isPending: true, submittedAt: 1 }}>Save</SaveButton>);
  const button = screen.getByRole("button", { name: "Save" });
  expect(button.hasAttribute("disabled")).toBe(true);
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(live().textContent).toBe("Saving…");
});

test("SaveButton › a form that runs its own save passes pending alone", () => {
  render(<SaveButton pending>Save</SaveButton>);
  expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
  expect(live().textContent).toBe("Saving…");
});

test("SaveButton › says Saved beside the button, then lets it go", () => {
  vi.useFakeTimers();
  render(<SaveButton mutation={{ ...idle, isSuccess: true, submittedAt: 1 }}>Save</SaveButton>);
  expect(live().textContent).toBe("Saved");
  act(() => void vi.advanceTimersByTime(5000));
  expect(live().textContent).toBe("");
});

test("SaveButton › draws its check only once the save is confirmed, a new one for each success; a failure has none", () => {
  const check = () => live().querySelector("svg[data-draw]");
  const { rerender } = render(<SaveButton mutation={{ ...idle, isPending: true, submittedAt: 1 }}>Save</SaveButton>);
  expect(check()).toBeNull();
  rerender(<SaveButton mutation={{ ...idle, isSuccess: true, submittedAt: 1 }}>Save</SaveButton>);
  const first = check();
  expect(first).not.toBeNull();
  rerender(<SaveButton mutation={{ ...idle, isPending: true, submittedAt: 2 }}>Save</SaveButton>);
  expect(check()).toBeNull();
  // A new element, so its drawing runs again (styles.css).
  rerender(<SaveButton mutation={{ ...idle, isSuccess: true, submittedAt: 2 }}>Save</SaveButton>);
  expect(check()).not.toBeNull();
  expect(check()).not.toBe(first);
  rerender(<SaveButton mutation={{ ...idle, error: new Error("boom"), submittedAt: 3 }}>Save</SaveButton>);
  expect(check()).toBeNull();
});

test("SaveButton › shows why it was refused, or a generic line when the error isn't written for a person", () => {
  const { rerender } = render(
    <SaveButton mutation={{ ...idle, error: Object.assign(new Error("Name taken."), { code: "BAD_REQUEST" }), submittedAt: 1 }}>Save</SaveButton>,
  );
  expect(screen.getByRole("alert").textContent).toBe("Name taken.");
  rerender(<SaveButton mutation={{ ...idle, error: new Error("select * from secrets"), submittedAt: 2 }}>Save</SaveButton>);
  expect(screen.getByRole("alert").textContent).toBe("Something went wrong. Try again.");
  rerender(
    <SaveButton errorText="Could not save." mutation={{ ...idle, error: new Error("boom"), submittedAt: 3 }}>
      Save
    </SaveButton>,
  );
  expect(screen.getByRole("alert").textContent).toBe("Could not save.");
});

test("SaveButton › of several mutations, the latest attempt is the one it reports", () => {
  render(
    <SaveButton
      mutation={[
        { ...idle, error: new Error("old"), submittedAt: 1 },
        { ...idle, isSuccess: true, submittedAt: 2 },
      ]}
    >
      Save
    </SaveButton>,
  );
  expect(live().textContent).toBe("Saved");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("SaveStatus › stands alone for a control that saves as it is used", () => {
  render(<SaveStatus mutation={{ ...idle, isSuccess: true, submittedAt: 1 }} />);
  expect(live().textContent).toBe("Saved");
});

// Not saves: a chat message, context for a Job, a sign-in, an answer, a budget top-up, an API key check, a pairing code looked up, a manager's step sent, an AI host's Connect, the agent picked for a table's new trigger, a two-factor step, a setup exported as a file, whose own button says what is checked. Any other form
// button of the app is a `SaveButton`, so no form saves in silence.
const NOT_SAVES = [
  "components/auth/AuthCard.tsx",
  "components/chat/ChatSpending.tsx",
  "components/chat/Composer.tsx",
  "components/chat/SetupPart.tsx",
  "components/data/TableTriggers.tsx",
  "components/questions/JobLimitItem.tsx",
  "components/questions/NoticeItem.tsx",
  "components/questions/QuestionForm.tsx",
  "components/runs/RunContext.tsx",
  "components/settings/CloudKeyStep.tsx",
  "components/settings/LoadCopy.tsx",
  "components/settings/MoveWorkspace.tsx",
  "components/settings/OwnAccount.tsx",
  "components/settings/SetupExportDialog.tsx",
  "components/shell/ReleaseWorkspace.tsx",
  "components/shell/SignInMethods.tsx",
  "components/shell/TwoFactorForm.tsx",
  "routes/_app.pair.tsx",
  "routes/connect/-consent.tsx",
];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : /\.tsx$/.test(e.name) && !/\.test\.tsx$/.test(e.name) ? [join(dir, e.name)] : [],
  );
}

test("every submit button of the app is a SaveButton, but those that aren't saves", () => {
  const root = join(import.meta.dirname, "..", "..");
  const raw = sources(root)
    .filter((file) => /<Button\s+type="submit"|<button[^>]*\btype="submit"/s.test(readFileSync(file, "utf8")))
    .map((file) => file.slice(root.length + 1));
  expect(raw.sort()).toEqual(NOT_SAVES);
});

test("SaveStatus › a refused save takes the focus to why, so a keyboard user isn't left on a button that was disabled", () => {
  const refused = { ...idle, error: Object.assign(new Error("Only a manager can change this."), { code: "FORBIDDEN" }), submittedAt: 1 };
  const { rerender } = render(<SaveButton mutation={{ ...idle, isPending: true, submittedAt: 1 }}>Save</SaveButton>);
  expect(document.activeElement).toBe(document.body);
  rerender(<SaveButton mutation={refused}>Save</SaveButton>);
  expect(document.activeElement).toBe(screen.getByRole("alert"));
  // Refused again: told again.
  act(() => screen.getByRole("button").focus());
  rerender(<SaveButton mutation={{ ...idle, isPending: true, submittedAt: 2 }}>Save</SaveButton>);
  rerender(<SaveButton mutation={{ ...refused, submittedAt: 2 }}>Save</SaveButton>);
  expect(document.activeElement).toBe(screen.getByRole("alert"));
});
