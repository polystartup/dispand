import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect } from "vitest";

/** From the keyboard, a question that takes the place of its button gets the focus on its safe answer, and gives it back to the button. */
export async function keyboardConfirm(ask: string, keep: string) {
  const user = userEvent.setup();
  const focused = (name: string) => waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name })));
  (await screen.findByRole("button", { name: ask })).focus();
  await user.keyboard("{Enter}");
  await focused(keep);
  await user.keyboard("{Enter}");
  await focused(ask);
}
