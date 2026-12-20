import { PassThrough } from "node:stream";
import { expect, test } from "vitest";
import { hiddenInput } from "./hidden.ts";
import { Stop } from "./runner.ts";

function terminal() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, modes: [] as boolean[] });
  const raw = Object.assign(stdin, { setRawMode: (on: boolean) => stdin.modes.push(on) });
  const stdout = new PassThrough();
  let shown = "";
  stdout.on("data", (d) => (shown += String(d)));
  return { stdin: raw, stdout, shown: () => shown };
}

test("a key typed hidden: raw mode on then off, erased characters gone, nothing echoed", async () => {
  const t = terminal();
  const answer = hiddenInput(t.stdin, t.stdout, "Key: ");
  // A mistyped key cleared with Ctrl-U, arrow keys (both modes), Option-arrows, the paste brackets and a tab: none of them in the key.
  t.stdin.write("wrong\u0015sk-\u001b[DSENT\u001bODX\u007f\u001b[200~\u001bbINEL\u001bf\u001b[201~\t\r");
  expect(await answer).toBe("sk-SENTINEL");
  expect(t.stdin.modes).toEqual([true, false]);
  expect(t.shown()).toBe("Key: \n");
});

test("Escape pressed alone drops only itself", async () => {
  const t = terminal();
  const answer = hiddenInput(t.stdin, t.stdout, "Key: ");
  t.stdin.write("\u001b");
  await new Promise((r) => setTimeout(r, 600)); // readline's wait before it reads a lone Escape
  t.stdin.write("sk-abc\r");
  expect(await answer).toBe("sk-abc");
});

test("Ctrl-C stops, and no terminal refuses", async () => {
  const t = terminal();
  const answer = hiddenInput(t.stdin, t.stdout, "Key: ");
  t.stdin.write("sk\u0003");
  await expect(answer).rejects.toBeInstanceOf(Stop);
  await expect(hiddenInput(new PassThrough(), new PassThrough(), "Key: ")).rejects.toBeInstanceOf(Stop);
});

test("a terminal closed before Enter stops, its raw mode undone", async () => {
  const t = terminal();
  const answer = hiddenInput(t.stdin, t.stdout, "Key: ");
  t.stdin.end("sk-half");
  await expect(answer).rejects.toThrow("The key wasn't typed.");
  expect(t.stdin.modes).toEqual([true, false]);
});
