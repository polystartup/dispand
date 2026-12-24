import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { io, lookupCommand, opener } from "./io.ts";

test("the browser is opened with each system's own opener, the URL one argument", () => {
  const url = "http://127.0.0.1:4000/x?a=1&b=2";
  expect(opener("darwin", url)).toEqual(["open", [url]]);
  expect(opener("linux", url)).toEqual(["xdg-open", [url]]);
  // `&` would split the command in cmd: quoted, with an empty window title first.
  expect(opener("win32", url)).toEqual(["cmd", ["/d", "/s", "/c", `start "" "${url}"`]]);
});

test("colour only on a terminal: piped, NO_COLOR or in CI logs, the labels are the plain words", () => {
  const tty = process.stdout.isTTY;
  const env = { NO_COLOR: process.env.NO_COLOR, FORCE_COLOR: process.env.FORCE_COLOR };
  try {
    process.stdout.isTTY = false;
    delete process.env.FORCE_COLOR;
    expect(io.paint!("problem", "problem")).toBe("problem");
    process.env.FORCE_COLOR = "1";
    expect(io.paint!("problem", "problem")).not.toBe("problem");
  } finally {
    process.stdout.isTTY = tty;
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("a redirect is answered, never followed to another host", async () => {
  const server = createServer((_, res) => res.writeHead(302, { location: "http://192.0.2.1/" }).end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    expect((await io.get(`http://127.0.0.1:${port}/runner/build.json`)).status).toBe(302);
  } finally {
    server.close();
  }
});

test("a program is looked up on PATH with each system's own command", () => {
  expect(lookupCommand("linux", "docker")).toEqual(["sh", ["-c", 'command -v "$1" >/dev/null', "sh", "docker"]]);
  expect(lookupCommand("win32", "multipass")).toEqual(["where", ["/q", "multipass"]]);
});

test("a command past its time limit is killed and fails, as a multipass waiting on a daemon that never starts", async () => {
  // A fake multipass that hangs, run by this Node so the test runs on Windows too.
  const multipass = join(mkdtempSync(join(tmpdir(), "dispand-cli-")), "multipass.mjs");
  writeFileSync(multipass, "setInterval(() => {}, 1000);\n");
  const started = Date.now();
  expect(await io.run(process.execPath, [multipass, "list"], { onLine: () => {}, timeout: 500 })).not.toBe(0);
  expect(Date.now() - started).toBeLessThan(5000);
});
