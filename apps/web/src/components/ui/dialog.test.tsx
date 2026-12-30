// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import "../../test/jsdom-shims.ts";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "./dialog.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./dropdown-menu.tsx";
import { Sheet, SheetContent, SheetTitle } from "./sheet.tsx";

afterEach(cleanup);

const focused = (name: string) => waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name })));

function DialogPage() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Rename</button>
      <DropdownMenu>
        <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={() => setOpen(true)}>Delete</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Sure?</DialogTitle>
          <input aria-label="Name" autoFocus />
        </DialogContent>
      </Dialog>
    </>
  );
}

/** A form mounted while open, and mounted again once saved, as the settings' sheets are. */
function SheetPage() {
  const [form, setForm] = useState(0);
  return (
    <>
      <button onClick={() => setForm(1)}>Add</button>
      {form > 0 && (
        <Sheet key={form} open onOpenChange={() => setForm(0)}>
          <SheetContent aria-describedby={undefined}>
            <SheetTitle>Tool</SheetTitle>
            <button onClick={() => setForm(form + 1)}>Save {form}</button>
          </SheetContent>
        </Sheet>
      )}
    </>
  );
}

test("a dialog opened from state gives the focus back to the button that opened it, each time", async () => {
  const user = userEvent.setup();
  render(<DialogPage />);
  for (let i = 0; i < 2; i++) {
    screen.getByRole("button", { name: "Rename" }).focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await focused("Rename");
  }
});

test("a dialog opened from a menu gives the focus back to the menu's button", async () => {
  const user = userEvent.setup();
  render(<DialogPage />);
  screen.getByRole("button", { name: "Actions" }).focus();
  await user.keyboard("{Enter}");
  await screen.findByRole("menuitem", { name: "Delete" });
  await user.keyboard("{Enter}");
  await screen.findByRole("dialog");
  await user.keyboard("{Escape}");
  await focused("Actions");
});

test("a sheet gives the focus back to its button, also once another took its place", async () => {
  const user = userEvent.setup();
  render(<SheetPage />);
  screen.getByRole("button", { name: "Add" }).focus();
  await user.keyboard("{Enter}");
  await screen.findByRole("dialog");
  await user.keyboard("{Escape}");
  await focused("Add");
  await user.keyboard("{Enter}");
  await user.click(await screen.findByRole("button", { name: "Save 1" }));
  await screen.findByRole("button", { name: "Save 2" });
  // The replaced sheet doesn't take the focus out of the new one.
  await new Promise((done) => setTimeout(done, 20));
  expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
  await user.keyboard("{Escape}");
  await focused("Add");
});

test("a dialog ignores an outside press that began before it last opened, and closes on one after", async () => {
  // A modal dialog makes the page inert to the pointer: the press is what is tested, not that check.
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  render(
    <>
      <button>Outside</button>
      <Dialog>
        <DialogTrigger>Open</DialogTrigger>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Sure?</DialogTitle>
        </DialogContent>
      </Dialog>
    </>,
  );
  await user.click(screen.getByRole("button", { name: "Open" }));
  await screen.findByRole("dialog");
  // A press whose start the clock puts before the opening: the one that reopened a closing dialog.
  const now = vi.spyOn(performance, "now").mockReturnValue(-1);
  await user.click(screen.getByRole("button", { name: "Outside", hidden: true }));
  now.mockRestore();
  expect(screen.getByRole("dialog")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Outside", hidden: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});
