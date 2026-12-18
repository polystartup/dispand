import { expect, test } from "vitest";
import { skillInputs } from "./skills.ts";
const skill = { name: "tidy", description: "Tidy", path: "/plugins/office/skills/tidy/SKILL.md", enabled: true, scope: "user", pluginId: null } as const;
test("a slash skill becomes a native Codex skill input and keeps its arguments", () => {
  expect(skillInputs("/office:tidy these rows", [skill])).toEqual([
    { type: "skill", name: "tidy", path: skill.path },
    { type: "text", text: "these rows", text_elements: [] },
  ]);
});
test("unknown, disabled or ambiguous skills stay ordinary text", () => {
  for (const skills of [[], [{ ...skill, enabled: false }], [skill, { ...skill, path: "/other/SKILL.md" }]]) {
    expect(skillInputs("/tidy rows", skills)).toEqual([{ type: "text", text: "/tidy rows", text_elements: [] }]);
  }
});

test("plugin catalogs preserve namespaces so skills sharing a leaf name remain invokable", async () => {
  const { skillCommands } = await import("./skills.ts");
  const skills = [
    { ...skill, pluginId: "office", description: "Office" },
    { ...skill, pluginId: "other", description: "Other", path: "/plugins/other/skills/tidy/SKILL.md" },
  ];
  expect(skillCommands(skills)).toEqual([
    { name: "office:tidy", description: "Office", nativeNamespace: "office" },
    { name: "other:tidy", description: "Other", nativeNamespace: "other" },
  ]);
  expect(skillInputs("/other:tidy rows", skills)[0]).toMatchObject({ type: "skill", path: skills[1]!.path });
});

test("user and repository skills sharing an .agents parent retain distinct identities", async () => {
  const { skillCommands } = await import("./skills.ts");
  const skills = [
    { ...skill, path: "/user/.agents/skills/tidy/SKILL.md", scope: "user" },
    { ...skill, path: "/project/.agents/skills/tidy/SKILL.md", scope: "repo" },
  ];
  expect(skillCommands(skills).map((s) => s.name)).toEqual(["user:tidy", "repo:tidy"]);
  expect(skillInputs("/repo:tidy rows", skills)[0]).toMatchObject({ type: "skill", path: skills[1]!.path });
});

test("same-scope collisions have stable distinct invocations without exposing local paths", async () => {
  const { skillCommands } = await import("./skills.ts");
  const skills = [
    { ...skill, path: "/one/.agents/skills/tidy/SKILL.md", scope: "user" },
    { ...skill, path: "/two/.agents/skills/tidy/SKILL.md", scope: "user" },
  ];
  const commands = skillCommands(skills);
  expect(commands[0]!.name).not.toBe(commands[1]!.name);
  for (const [i, command] of commands.entries()) {
    expect(command.name).not.toContain("/");
    expect(skillInputs(`/${command.name}`, skills)[0]).toMatchObject({ type: "skill", path: skills[i]!.path });
  }
});

test("an exact user-scope identity wins over a plugin's shorthand alias", async () => {
  const { skillCommands } = await import("./skills.ts");
  const skills = [
    { ...skill, pluginId: "user@catalog", path: "/plugins/user/skills/tidy/SKILL.md" },
    { ...skill, path: "/user/.agents/skills/tidy/SKILL.md", scope: "user" },
  ];
  expect(skillCommands(skills).map((s) => s.name)).toEqual(["user@catalog:tidy", "user:tidy"]);
  expect(skillInputs("/user:tidy", skills)[0]).toMatchObject({ type: "skill", path: skills[1]!.path });
});

test("a package alias never shadows an exact Codex scope name, and still resolves without one", () => {
  const plugin = { ...skill, pluginId: "user@catalog", path: "/plugins/user/skills/tidy/SKILL.md" };
  const local = { ...skill, path: "/user/.agents/skills/tidy/SKILL.md", scope: "user" };
  const aliases = [{ alias: "user", namespace: "user@catalog" }];
  expect(skillInputs("/user:tidy rows", [plugin, local], aliases)[0]).toMatchObject({ type: "skill", path: local.path });
  expect(skillInputs("/user:tidy rows", [{ ...plugin, pluginId: "native@catalog" }], [{ alias: "user", namespace: "native@catalog" }])).toEqual([
    { type: "skill", name: "tidy", path: plugin.path },
    { type: "text", text: "rows", text_elements: [] },
  ]);
});

test("a staged skill Codex already names `<package>:<skill>` keeps that one name", async () => {
  const { skillCommands } = await import("./skills.ts");
  const staged = { ...skill, name: "tidy:tidy", path: "/session/plugins/tidy/skills/tidy/SKILL.md", description: "Tidy" };
  expect(skillCommands([staged]).map((c) => c.name)).toEqual(["tidy:tidy"]);
  expect(skillInputs("/tidy:tidy rows", [staged])[0]).toEqual({ type: "skill", name: "tidy:tidy", path: staged.path });
});

test("a skill the session holds and Codex's home too is one skill, the session's own, under either of its names", async () => {
  const { nativeTwins, skillCommands } = await import("./skills.ts");
  const native = {
    ...skill,
    name: "acme-office:Tidy up",
    path: "/home/.codex/plugins/cache/mk/acme-office/1/skills/tidy/SKILL.md",
    pluginId: "acme-office@mk",
  };
  const own = { ...skill, name: "office:tidy", path: "/state/plugins/office/skills/tidy/SKILL.md" };
  const aliases = [{ alias: "office", namespace: "acme-office@mk" }];
  // Kept as it is: a skill the session has no copy of, and another plugin's of the same name.
  const alone = { ...native, name: "acme-office:sort", path: "/home/.codex/plugins/cache/mk/acme-office/1/skills/sort/SKILL.md" };
  const other = { ...native, pluginId: "other@mk", name: "other:tidy" };
  const skills = [native, own, alone, other];
  expect([...nativeTwins(skills, aliases)]).toEqual([[native, own]]);
  const checkout = { ...own, path: "/run/.agents/skills/plugins/office/skills/skills/tidy/SKILL.md", scope: "repo" };
  expect([...nativeTwins([native, checkout, own], aliases).values()]).toEqual([own]);
  // An import drops the folders above a skill's own, wherever the plugin keeps it; one inside another skill stays there.
  const at = (s: typeof native | typeof own, path: string) => ({ ...s, path: s.path.replace("skills/tidy/", path) });
  const inner = at(own, "skills/docs/tidy/");
  for (const [path, twin] of [
    ["skills/team/tidy/", own],
    ["recipes/tidy/", own],
    ["skills/docs/tidy/", inner],
  ] as const)
    expect([...nativeTwins([at(native, path), own, inner], aliases).values()], path).toEqual([twin]);
  expect(skillCommands(skills, aliases).map((c) => c.name)).toEqual(["office:tidy", "acme-office:sort", "other:tidy"]);
  expect(skillCommands(skills)).toHaveLength(4);
  for (const text of ["/office:tidy", "/acme-office:tidy", "/acme-office@mk:tidy"]) {
    const named = { ...native, name: "acme-office:tidy" };
    expect(skillInputs(`${text} rows`, [named, own, alone, other], aliases)[0], text).toEqual({ type: "skill", name: "office:tidy", path: own.path });
  }
});

test("a skill its machine's owner turned off in Codex's home is listed off and isn't run from the session's copy either", async () => {
  const { skillCommands } = await import("./skills.ts");
  const native = { ...skill, name: "office:tidy", path: "/home/.codex/plugins/cache/mk/office/1/skills/tidy/SKILL.md", pluginId: "office@mk", enabled: false };
  const own = { ...skill, name: "office:tidy", path: "/state/plugins/office/skills/tidy/SKILL.md" };
  const sort = { ...own, name: "office:sort", path: "/state/plugins/office/skills/sort/SKILL.md" };
  const aliases = [{ alias: "office", namespace: "office@mk" }];
  // One skill, under its copy's name: the server leaves it out of the picker, and its workspace skill with it.
  expect(skillCommands([native, own, sort], aliases)).toEqual([
    { name: "office:tidy", description: "Tidy", enabled: false },
    { name: "office:sort", description: "Tidy" },
  ]);
  // Turned off by name, the session's copy goes too; with no copy, the native one is listed off.
  expect(skillCommands([{ ...own, enabled: false }, sort])[0]).toEqual({ name: "office:tidy", description: "Tidy", enabled: false });
  expect(skillCommands([native])).toEqual([{ name: "office:tidy", description: "Tidy", nativeNamespace: "office@mk", enabled: false }]);
  for (const text of ["/office:tidy", "/office@mk:tidy", "/tidy"])
    expect(
      skillInputs(text, [native, own, sort], aliases).map((i) => i.type),
      text,
    ).toEqual(["text"]);
});

test("a command names the person's own skill, never a plugin's that shares its name", async () => {
  const { skillCommands } = await import("./skills.ts");
  const mine = { ...skill, path: "/home/.agents/skills/tidy/SKILL.md" };
  const repo = { ...skill, path: "/run/.agents/skills/tidy/SKILL.md", scope: "repo" };
  // A plugin named `user`, installed in Codex's home, with the session's copy.
  const native = { ...skill, name: "user:tidy", path: "/home/.codex/plugins/cache/mk/user/1/skills/tidy/SKILL.md", pluginId: "user@mk" };
  const own = { ...skill, name: "user:tidy", path: "/state/plugins/user/skills/tidy/SKILL.md" };
  const aliases = [{ alias: "user", namespace: "user@mk" }];
  for (const listed of [
    [mine, repo, native, own],
    [mine, repo, own],
  ]) {
    const names = skillCommands(listed, aliases).map((c) => c.name);
    expect(names).toEqual(["user:tidy", "repo:tidy", expect.stringMatching(/^user:tidy~[a-f0-9]{12}$/)]);
    expect(skillInputs("/user:tidy rows", listed, aliases)[0]).toMatchObject({ type: "skill", path: mine.path });
    expect(skillInputs(`/${names[2]} rows`, listed, aliases)[0]).toMatchObject({ type: "skill", path: own.path });
  }
});
