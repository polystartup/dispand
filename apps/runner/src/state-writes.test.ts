import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

// One rule for the runner's state on disk (config, token, state.json, sessions.json, backlog
// rewrites): replaced only through writeDurable. The backlog's appends go through its own fd.
// skills.ts and memory.ts write no state: a session's skill and memory files, each created once
// (O_EXCL), never replaced, and removed with the session. plugin-servers.ts neither: a plugin's
// files, each created once (O_EXCL) in a fresh folder renamed whole into place, never replaced.
// attachments.ts neither: a chat message's files in a run folder, each created once (O_EXCL) and renamed whole into place, never replaced.
// claude-code.ts neither: the image's Claude Code, installed in a fresh folder renamed whole into place.
// file-args.ts neither: a plugin call's copies of Job files, each created once (O_EXCL) in a fresh folder, removed after the call.
// out-files.ts neither: it renames a file a plugin returned, in that plugin's outbox, to claim it before reading it.
// workdir.ts neither: a run folder's cache .gitignore, created once (O_EXCL) in the folder it has just made, never replaced.
test("no runner source writes or renames a file except through writeDurable", () => {
  const dir = join(import.meta.dirname);
  const offenders = readdirSync(dir)
    .filter(
      (f) =>
        f.endsWith(".ts") &&
        !f.endsWith(".test.ts") &&
        f !== "durable.ts" &&
        f !== "skills.ts" &&
        f !== "memory.ts" &&
        f !== "plugin-servers.ts" &&
        f !== "attachments.ts" &&
        f !== "claude-code.ts" &&
        f !== "file-args.ts" &&
        f !== "out-files.ts" &&
        f !== "workdir.ts",
    )
    .filter((f) =>
      /\b(writeFileSync|renameSync|writeFile|rename|appendFileSync|appendFile|copyFileSync|copyFile)\s*\(/.test(readFileSync(join(dir, f), "utf8")),
    );
  expect(offenders).toEqual([]);
});
