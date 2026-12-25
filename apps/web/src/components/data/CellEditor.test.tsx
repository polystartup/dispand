// @vitest-environment jsdom
import type { Cell, FieldSchema } from "@dispand/domain/data/fields";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { CellEditor } from "./CellEditor.tsx";

afterEach(cleanup);

const field = (type: FieldSchema["type"], choices: FieldSchema["choices"] = []): FieldSchema => ({ id: "f", name: "Field", type, choices });

function setup(f: FieldSchema, value: Cell = null) {
  const onCommit = vi.fn();
  const onCancel = vi.fn();
  render(<CellEditor field={f} value={value} onCommit={onCommit} onCancel={onCancel} />);
  return { onCommit, onCancel, user: userEvent.setup() };
}

test("number editor commits a number", async () => {
  const { onCommit, user } = setup(field("number"));
  await user.keyboard("1 234,5{Enter}");
  expect(onCommit).toHaveBeenCalledWith(1234.5, "Enter");
});

test("an invalid number shows why and does not commit", async () => {
  const { onCommit, user } = setup(field("number"));
  await user.keyboard("lots{Enter}");
  expect(onCommit).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toContain("expected a number");
});

test("leaving the editor on a value that doesn't fit keeps it, with its reason, and leaves the focus where it went", async () => {
  const { onCommit, onCancel, user } = setup(field("number"));
  render(<input aria-label="Elsewhere" />);
  await user.keyboard("1,234");
  await user.click(screen.getByRole("textbox", { name: "Elsewhere" }));
  expect(screen.getByRole("alert").textContent).toContain("can be read two ways");
  expect((screen.getByRole("textbox", { name: "Field" }) as HTMLInputElement).value).toBe("1,234");
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Elsewhere" }));
  expect(onCommit).not.toHaveBeenCalled();
  expect(onCancel).not.toHaveBeenCalled();
});

test("Escape cancels", async () => {
  const { onCommit, onCancel, user } = setup(field("text"), "Old");
  await user.keyboard("{Control>}a{/Control}New{Escape}");
  expect(onCancel).toHaveBeenCalled();
  expect(onCommit).not.toHaveBeenCalled();
});

test("Tab commits and moves on", async () => {
  const { onCommit, user } = setup(field("text"));
  await user.keyboard("Dispand{Tab}");
  expect(onCommit).toHaveBeenCalledWith("Dispand", "Tab");
});

test("long text commits on Cmd+Enter, not Enter", async () => {
  const { onCommit, user } = setup(field("long-text"));
  await user.keyboard("one{Enter}two");
  expect(onCommit).not.toHaveBeenCalled();
  await user.keyboard("{Meta>}{Enter}{/Meta}");
  expect(onCommit).toHaveBeenCalledWith("one\ntwo", undefined);
});

test("single-select commits the choice id, and Clear empties it", async () => {
  const f = field("single-select", [
    { id: "c_idea", label: "Idea" },
    { id: "c_live", label: "Live" },
  ]);
  const { onCommit, user } = setup(f, "c_idea");
  await user.click(screen.getByRole("option", { name: "Live" }));
  expect(onCommit).toHaveBeenCalledWith("c_live");
  await user.click(screen.getByRole("button", { name: "Clear" }));
  expect(onCommit).toHaveBeenLastCalledWith(null);
});

const stages = field("single-select", [
  { id: "c_new", label: "New" },
  { id: "c_live", label: "Live" },
  { id: "c_won", label: "Won" },
  { id: "c_wait", label: "Waiting" },
]);
const focused = () => document.activeElement?.textContent;

test("the arrows, Home and End move in a choice list without choosing", async () => {
  const { onCommit, user } = setup(stages);
  expect(focused()).toBe("New");
  await user.keyboard("{ArrowUp}");
  expect(focused()).toBe("New");
  await user.keyboard("{ArrowDown}{ArrowDown}");
  expect(focused()).toBe("Won");
  await user.keyboard("{ArrowUp}");
  expect(focused()).toBe("Live");
  await user.keyboard("{End}");
  expect(focused()).toBe("Waiting");
  await user.keyboard("{ArrowDown}");
  expect(focused()).toBe("Waiting");
  await user.keyboard("{Home}");
  expect(focused()).toBe("New");
  expect(onCommit).not.toHaveBeenCalled();
});

test("typing a letter in a choice list goes to the next choice that starts with it", async () => {
  const { user } = setup(stages);
  await user.keyboard("w");
  expect(focused()).toBe("Won");
  await user.keyboard("w");
  expect(focused()).toBe("Waiting");
  await user.keyboard("w");
  expect(focused()).toBe("Won");
  await user.keyboard("z");
  expect(focused()).toBe("Won");
});

test.each([" ", "{Enter}"])("'%s' chooses the focused choice", async (key) => {
  const { onCommit, user } = setup(stages);
  await user.keyboard(`{ArrowDown}${key}`);
  expect(onCommit).toHaveBeenCalledExactlyOnceWith("c_live");
});

test("a choice list is one Tab stop: its chosen option, then the one the arrows reached", async () => {
  const user = userEvent.setup();
  render(<CellEditor field={stages} value="c_live" inline={false} onCommit={() => {}} onCancel={() => {}} />);
  await user.tab();
  expect(focused()).toBe("Live");
  await user.keyboard("{ArrowDown}");
  await user.tab();
  expect(focused()).toBe("Clear");
  await user.tab({ shift: true });
  expect(focused()).toBe("Won");
});
