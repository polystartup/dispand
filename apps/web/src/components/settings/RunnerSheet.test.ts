import { MIN_CLAUDE, MIN_CODEX } from "@dispand/runner-protocol";
import { expect, test } from "vitest";
import { cliSummary } from "./RunnerSheet.tsx";

const t = ((key: string, values?: Record<string, unknown>) => `${key}${values ? JSON.stringify(values) : ""}`) as never;
const runner = (clis: Record<string, unknown>) => ({ clis, lastSeenAt: new Date().toISOString() }) as never;

test("a runner whose workers use its own OpenAI key is shown with that key, never as signed in", () => {
  expect(cliSummary(t, runner({ codex: { version: "0.169.0", signedIn: false }, modelKeys: ["openai"] }))).toBe('runners.codexKey{"version":"0.169.0"}');
  expect(cliSummary(t, runner({ codex: { version: "0.169.0", signedIn: false } }))).toBe('runners.codexSignedOut{"version":"0.169.0"}');
  expect(cliSummary(t, runner({ codex: { version: "0.169.0", signedIn: true } }))).toBe('runners.codex{"version":"0.169.0"}');
});

test("a container runner's CLI without its provider's key says so, whatever its own sign-in", () => {
  const clis = { sandboxed: true, claude: MIN_CLAUDE, codex: { version: "0.169.0", signedIn: true } };
  expect(cliSummary(t, runner(clis))).toBe(
    `runners.noKey{"cli":"Claude Code","version":"${MIN_CLAUDE}","provider":"provider.anthropic"} · runners.noKey{"cli":"Codex","version":"0.169.0","provider":"provider.openai"}`,
  );
  expect(cliSummary(t, runner({ ...clis, modelKeys: ["anthropic", "openai"] }))).toBe(
    `runners.claude{"version":"${MIN_CLAUDE}"} · runners.codexKey{"version":"0.169.0"}`,
  );
});

test("a CLI older than sessions run on is said too old, with the version it needs", () => {
  const codex = (version: string) => ({ codex: { version, signedIn: false } });
  expect(cliSummary(t, runner({ claude: MIN_CLAUDE }))).toBe(`runners.claude{"version":"${MIN_CLAUDE}"}`);
  expect(cliSummary(t, runner({ claude: "2.1.9" }))).toBe(`runners.tooOld{"cli":"Claude Code","version":"2.1.9","min":"${MIN_CLAUDE}"}`);
  expect(cliSummary(t, runner(codex(MIN_CODEX)))).toBe(`runners.codexSignedOut{"version":"${MIN_CODEX}"}`);
  expect(cliSummary(t, runner(codex("0.99.0")))).toBe(`runners.tooOld{"cli":"Codex","version":"0.99.0","min":"${MIN_CODEX}"}`);
});
