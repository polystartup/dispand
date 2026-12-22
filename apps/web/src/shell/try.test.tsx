// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import shell from "./try.tsx";

afterEach(cleanup);

test.each(["en", "fr"] as const)("the demo notice says it is a demo, in %s, and links to self-hosting", (language) => {
  const messages: Record<string, string> = shell.messages[language];
  const Notice = shell.notice;
  render(<Notice t={(key: string) => messages[key] ?? key} />);
  const note = screen.getByRole("note");
  expect(note.textContent).toContain(messages["try.title"]);
  expect(note.textContent).toContain("npx dispand try");
  expect(screen.getByRole("link", { name: messages["try.selfHost"] }).getAttribute("href")).toMatch(/self-hosting\/install\.md$/);
});
