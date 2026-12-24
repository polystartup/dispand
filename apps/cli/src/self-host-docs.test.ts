// The commands of the self-hosting guide, run as a person pastes them, with a fake `docker`.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";

const GUIDE = join(import.meta.dirname, "../../../docs/user/self-hosting");

/** The page's one `sh` block that holds `text`, without its list's indentation. */
function block(page: string, text: string) {
  const blocks = [...readFileSync(join(GUIDE, page), "utf8").matchAll(/^( *)```sh\n([\s\S]*?)^ *```$/gm)]
    .map((m) => m[2]!.replaceAll(new RegExp(`^${m[1]}`, "gm"), ""))
    .filter((code) => code.includes(text));
  expect(blocks).toHaveLength(1);
  return blocks[0]!;
}

/** Runs `script` with `sh` in a folder of its own, where `docker` logs its arguments, then does `docker`. */
function sh(script: string, docker = "") {
  const dir = mkdtempSync(join(tmpdir(), "self-host-docs-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "docker"), `#!/bin/sh\necho "$*" >> "${dir}/docker.log"\n${docker}\n`, { mode: 0o755 });
  spawnSync("sh", ["-c", script], { cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  return { dir, read: (file: string) => readFileSync(join(dir, file), "utf8") };
}

test("the manual backup starts the app again when Ctrl-C stops the dump", () => {
  // At a prompt, Ctrl-C kills what runs in the foreground (here the dump's subshell), never the person's shell.
  const { read } = sh(block("backup.md", "> dispand.dump\n"), `case "$*" in *pg_dump*) kill -s INT "$PPID" ;; esac`);
  expect(read("docker.log").trim().split("\n").at(-1)).toBe("compose start app");
});

test.each(["INT", "TERM", "HUP"])("the nightly backup starts the app again when SIG%s stops it", (signal) => {
  const script = block("backup.md", "#!/bin/sh").replace(/^cd .*$/m, "");
  const { read } = sh(script, `case "$*" in *pg_dump*) kill -s ${signal} "$PPID" ;; esac`);
  const calls = read("docker.log").trim().split("\n");
  expect(calls).toHaveLength(3);
  expect(calls[1]).toContain("pg_dump");
  expect(calls[2]).toBe("compose start app");
});

test.each(["INT", "TERM", "HUP"])("a second SIG%s doesn't cut the nightly backup's restart of the app short", (signal) => {
  const script = block("backup.md", "#!/bin/sh").replace(/^cd .*$/m, "");
  // A command inherits the signals its script ignores, so this restart lives only if the script ignores them by then.
  const { read } = sh(script, `case "$*" in *pg_dump*) kill -s ${signal} "$PPID" ;; *start*) kill -s ${signal} $$; echo done > started ;; esac`);
  expect(read("started")).toBe("done\n");
});

test("each page that recreates the app in an upgrade or a key rotation says how to keep a telemetry stack started with -f", () => {
  for (const page of ["upgrade.md", "secret-key.md"]) {
    const text = readFileSync(join(GUIDE, page), "utf8");
    expect(text, page).toContain("(telemetry.md#example-stack)");
    expect(text, page).toContain("`COMPOSE_FILE`");
  }
});

test("the example telemetry stack is in .env, so a plain docker compose keeps it", () => {
  const { read } = sh(block("telemetry.md", "DISPAND_GRAFANA_PASSWORD="));
  expect(read(".env")).toContain("\nCOMPOSE_FILE=compose.yaml:compose.override.yaml:otel/compose.yaml\n");
  for (const page of readdirSync(GUIDE)) expect(readFileSync(join(GUIDE, page), "utf8")).not.toContain("docker compose -f");
});

test("the example telemetry stack's own file starts it with the guide's files, the loopback-only port included", () => {
  const stack = readFileSync(join(GUIDE, "../../../deploy/otel/compose.yaml"), "utf8");
  expect(stack).not.toContain("docker compose -f");
  expect(stack).toContain("COMPOSE_FILE=compose.yaml:compose.override.yaml:otel/compose.yaml");
});

test.each([
  ["backup.md", "> dispand.dump\n", "dispand.dump"],
  ["install.md", "cat > .env", ".env"],
])("%s keeps its files private without changing the umask of the person's shell", (page, text, file) => {
  const { dir } = sh(`umask 022\n${block(page, text)}\n: > after`);
  expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "after")).mode & 0o777).toBe(0o644);
});
