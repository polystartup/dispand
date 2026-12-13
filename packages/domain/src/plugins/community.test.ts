import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { directorySkills, marketplaces, plugins, skillPackages } from "../db/schema.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { proposalView } from "../platform/proposals.ts";
import { router } from "../rpc/router.ts";
import { approveAs, asCli, onCloudSession, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { fixtureRepo, skillMd } from "./test-support.ts";

// Community skills (`plugins/community.ts`): an install from a repository the skill directory gave the workspace marks its
// package community, whoever proposed it; its card shows the commit the token binds, the files whole, the license, scripts
// and the directory's numbers; and it, like an agent given such a package, is classified as giving third-party instructions.

const REVIEW = `---\nname: review-code\ndescription: Reviews code.\nlicense: MIT\n---\n\n# Review\nRead the diff\u202e carefully.\n`;

async function setup() {
  const context = Object.assign(await ownerContext(), { gitFileUrls: true });
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const job: JobIdentity = {
    runId: (await call(router.jobs.start, { triggerId: trigger.id }, { context })).runId,
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    agentId: agent.id,
  };
  // Previews read outside text: only a cloud session may (`PlatformTool.steers`).
  await onCloudSession(context.db, job.runId);
  const tool = (name: string, input: unknown) => callPlatformTool(context, job, name, input);
  const propose = async (items: unknown[]) => {
    const made = (await tool("propose", { outcome: "Review code", difference: "Reviews arrive once approved.", items })) as {
      ok: boolean;
      output: { proposalId: string };
      error?: string;
    };
    expect(made, made.error).toMatchObject({ ok: true });
    return made.output.proposalId;
  };
  /** Installs `skill` of the marketplace at `url` through an approved proposal: its card, and its package once made. */
  const install = async (url: string, skill: string) => {
    const market = await call(router.marketplaces.add, { url }, { context });
    const [row] = await context.db.select().from(marketplaces).where(eq(marketplaces.id, market.id));
    const entry = { marketplaceId: market.id, entryName: row!.entries[0]!.name };
    const previewed = (await tool("plugins_preview", entry)) as { output: { reviewed: string }; error?: string };
    expect(previewed, previewed.error).toMatchObject({ ok: true });
    const id = await propose([{ tool: "plugins_install", input: { ...entry, reviewed: previewed.output.reviewed, skills: [skill] } }]);
    const view = (await proposalView(context.db, context.ownerId, id))!;
    await approveAs(context.db, id, context.ownerId);
    expect(await tool("proposal_apply", { proposalId: id })).toMatchObject({ ok: true });
    const [pkg] = await context.db
      .select({ id: skillPackages.id, community: skillPackages.community })
      .from(skillPackages)
      .innerJoin(plugins, eq(plugins.id, skillPackages.pluginId))
      .where(eq(plugins.marketplaceId, market.id));
    return { view, pkg: pkg! };
  };
  return { context, harness, propose, install };
}

test("community skills › an install from a repository the directory gave is marked, and its card shows what the token binds", async () => {
  const s = await setup();
  const repo = fixtureRepo({ "skills/review-code/SKILL.md": REVIEW, "skills/review-code/scripts/check.sh": "#!/bin/sh\necho ok\n" });
  const other = fixtureRepo({ "skills/plain-words/SKILL.md": skillMd("plain-words") });
  onTestFinished(() => {
    repo.remove();
    other.remove();
  });
  // What an approved search read: this repository, with the directory's numbers for its skill.
  await s.context.db.insert(directorySkills).values({
    workspaceId: s.context.workspaceId,
    skillId: "acme/skills/review-code",
    repository: repo.url,
    name: "review-code",
    page: "https://skills.example/acme/skills/review-code",
    installs: 4200,
    audits: [{ provider: "Socket", status: "pass" }],
  });

  const community = await s.install(repo.url, "review-code");
  expect(community.pkg.community).toBe(true);
  expect(community.view.items[0]!.shown).toMatchObject({
    community: {
      source: repo.url,
      sha: repo.sha,
      tree: null,
      skills: [
        {
          name: "review-code",
          license: "MIT",
          scripts: true,
          directory: { page: "https://skills.example/acme/skills/review-code", installs: 4200, audits: [{ provider: "Socket", status: "pass" }] },
        },
      ],
    },
  });
  const files = (community.view.items[0]!.shown as { community: { skills: { files: { path: string; size: number; text: string }[] }[] } }).community.skills[0]!
    .files;
  // Every file whole, invisible and direction-changing characters written out.
  expect(files).toContainEqual({ path: "review-code/SKILL.md", size: Buffer.byteLength(REVIEW), text: REVIEW.replace("\u202e", "⟨U+202E⟩") });
  expect(files).toContainEqual({ path: "review-code/scripts/check.sh", size: 18, text: "#!/bin/sh\necho ok\n" });
  expect(community.view.consequences).toEqual([
    { item: 0, kind: "access" },
    { item: 0, kind: "instructions" },
  ]);

  // A repository the directory never gave: an ordinary install.
  const plain = await s.install(other.url, "plain-words");
  expect(plain.pkg.community).toBe(false);
  expect(plain.view.items[0]!.shown).not.toHaveProperty("community");
  expect(plain.view.consequences).toEqual([{ item: 0, kind: "access" }]);

  // An agent given the community package: its Jobs ask before every change, and its card says so.
  const agent = { name: "Reviewer", harnessId: s.harness.id, systemPrompt: "Review.", bundles: ["data"] };
  const given = await s.propose([
    { tool: "agents_create", input: { ...agent, skillPackageIds: [community.pkg.id] } },
    { tool: "agents_create", input: { ...agent, name: "Writer", skillPackageIds: [plain.pkg.id] } },
  ]);
  expect((await proposalView(s.context.db, s.context.ownerId, given))!.consequences).toEqual([
    { item: 0, kind: "access" },
    { item: 0, kind: "instructions" },
    { item: 1, kind: "access" },
  ]);
});

test("community skills › the tree link is built from GitHub's address and the commit, never from the repository's text", async () => {
  const { communityCard } = await import("./community.ts");
  const read = (url: string, nativeRoot: string) => ({
    url,
    sha: "a".repeat(40),
    nativeRoot,
    contents: { skills: [] } as never,
  });
  expect(communityCard(read("https://github.com/acme/skills.git", "skills/review code"), [], []).tree).toBe(
    `https://github.com/acme/skills/tree/${"a".repeat(40)}/skills/review%20code`,
  );
  expect(communityCard(read("https://github.com/acme/skills.git", "."), [], [])).toMatchObject({
    path: null,
    tree: `https://github.com/acme/skills/tree/${"a".repeat(40)}`,
  });
  expect(communityCard(read("https://git.example/acme/skills.git", "."), [], []).tree).toBeNull();
});

test("community skills › a repository is one however its address is spelled, and a NUL is written out", async () => {
  const { communityCard, repositoryKey } = await import("./community.ts");
  for (const url of [
    "https://github.com/Acme/Skills.git",
    "https://github.com/acme/skills",
    "https://github.com/acme/skills/",
    "git@github.com:acme/skills.git",
    "https://github.com/acme/%73kills",
  ])
    expect(repositoryKey(url)).toBe("github.com/acme/skills");
  expect(repositoryKey("https://git.example/acme/skills.git")).toBe("https://git.example/acme/skills.git");
  const card = communityCard(
    {
      url: "https://github.com/acme/skills.git",
      sha: "a".repeat(40),
      nativeRoot: ".",
      contents: { skills: [{ name: "wasm", description: "", files: [{ path: "wasm/mod.wasm", content: new Uint8Array([0, 0x61, 0x73, 0x6d]) }] }] } as never,
    },
    ["wasm"],
    [],
  );
  expect(card.skills[0]!.files).toEqual([{ path: "wasm/mod.wasm", size: 4, text: "⟨U+0000⟩asm" }]);
  // A BOM before the frontmatter, as the package loader accepts it: the license is still read.
  const withBom = communityCard(
    {
      url: "https://github.com/acme/skills.git",
      sha: "a".repeat(40),
      contents: {
        skills: [
          {
            name: "bom",
            description: "",
            files: [{ path: "bom/SKILL.md", content: new TextEncoder().encode("\ufeff---\nname: bom\ndescription: B.\nlicense: MIT\n---\n") }],
          },
        ],
      } as never,
    },
    ["bom"],
    [],
  );
  expect(withBom.skills[0]!.license).toBe("MIT");
});

test("community skills › a skill too large to show whole on a proposal is refused before its text is rendered", async () => {
  const { cardTooLarge } = await import("./community.ts");
  const contents = { skills: [{ name: "big", description: "", files: [{ path: "big/SKILL.md", content: new Uint8Array(70_000) }] }] } as never;
  expect(cardTooLarge(contents, ["big"], 64 * 1024)).toMatch(/too large to show the owner whole/);
  expect(cardTooLarge(contents, [], 64 * 1024)).toBeNull();
});
