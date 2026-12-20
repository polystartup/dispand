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
  t.stdin.write("sk-SENTX\u007fINEL\r");
  expect(await answer).toBe("sk-SENTINEL");
  expect(t.stdin.modes).toEqual([true, false]);
  expect(t.shown()).toBe("Key: \n");
});

test("Ctrl-C stops, and no terminal refuses", async () => {
  const t = terminal();
  const answer = hiddenInput(t.stdin, t.stdout, "Key: ");
  t.stdin.write("sk\u0003");
  await expect(answer).rejects.toBeInstanceOf(Stop);
  await expect(hiddenInput(new PassThrough(), new PassThrough(), "Key: ")).rejects.toBeInstanceOf(Stop);
});
