import { ORPCError } from "@orpc/server";
import { openToAll } from "../access/settings.ts";
import { ownersAloneAt } from "../access/kinds.ts";
import { and, asc, eq, or, sql } from "drizzle-orm";
import { z } from "zod";
import { recordAgentUpdated } from "../agents/audit.ts";
import { recordAudit } from "../audit/record.ts";
import { limitSkills } from "../access/limit-writes.ts";
import type { Db, Tx } from "../db/client.ts";
import { agents, agentSkills, runs, skillFiles, skillPackages } from "../db/schema.ts";
import { isSteered } from "../engine/steering.ts";
import { newId } from "../ids.ts";
import { errorKind } from "../log.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "../platform/call.ts";
import type { Rights } from "../platform/rights.ts";
import { inSpan, tracer } from "../telemetry/index.ts";
import { jobReader, openAgent } from "../triggers/access.ts";
import { StorableText } from "../workflows/model.ts";
import { MAX_DESCRIPTION, MAX_FILES, PackageError, PLATFORM_SKILL, SKILL_NAME, skillMd, type SkillFile, validatePackage } from "./package.ts";
import { fingerprintOf, store } from "./procedures.ts";
import { message, sentence } from "../messages/index.ts";
import { accessible } from "../access/check.ts";
import { notThereFor } from "../access/cant-open.ts";
import type { AccessLevel } from "../db/schema.ts";
import { sharedWriteHeld } from "../memory/tools.ts";
import { onStem } from "./stem.ts";
import { holdsAll } from "../workspace/permissions.ts";

// `skills_write`: an agent proposes a new skill, or a change of one of the workspace's own, as
// text files, and nothing is saved before a person approves it: the tool is a grant, made only as
// an item of an approved proposal (`platform/call.ts`). The approval is the consent, so what the
// card shows is what is saved: every file whole, the skill's files as they were when it was
// proposed (`shown.before`), the agents that follow it, and whether the proposing Job had read
// text from outside. A skill changed since is never overwritten: the fingerprint read then must
// still be its own. Once saved, the skill is the workspace's own, as one a person wrote.

const traces = tracer("skills");

const TextFile = z.object({
  path: z
    .string()
    .min(1)
    .max(255)
    .refine(
      (p) => !p.startsWith("/") && !p.split("/").some((part) => part === "" || part === "." || part === ".."),
      "a relative path, such as references/terms.md",
    )
    .refine((p) => p !== "SKILL.md", "SKILL.md is made of description and instructions"),
  text: StorableText(100_000),
});

export const WriteInput = z.object({
  kind: z.enum(["create", "change"]).describe("create: a new skill; change: one that exists, by its name"),
  name: z
    .string()
    .regex(SKILL_NAME, "lowercase letters, digits and hyphens, at most 64")
    .describe("The skill's name: a new one's, or the name of the skill to change"),
  description: StorableText(MAX_DESCRIPTION).trim().min(1).describe("When to use it, in one or two sentences: agents read this to decide"),
  instructions: StorableText(100_000).describe("SKILL.md's text after its frontmatter: how to do the work, as the person told you"),
  files: z
    .array(TextFile)
    .max(MAX_FILES - 1)
    .optional()
    .describe(
      "Every other file, each whole (templates, references), text only. On a change, omitted keeps its other files as they are; given, they replace them all",
    ),
  forMe: z
    .boolean()
    .default(true)
    .describe(
      "A new skill goes to your own agent. false: to no agent yet (only an agent that configures the workspace; once applied, propose the agents_update that gives it)",
    ),
});
type WriteInput = z.infer<typeof WriteInput>;

export const ReadInput = z.strictObject({ name: z.string().max(64).describe("The skill's name") });

export const WRITE_DESCRIPTION =
  "Saves a skill once a person approves it: a new one, or a change of one of the workspace's own (never a built-in, plugin or community skill). Use it when the person corrects how you do a kind of work, or walks you through a task, so the next Jobs do it their way; a fact goes to memory instead. Without the right to configure the workspace, only a skill your agent holds or a new one for it. A change gives the whole skill as it should read: read it first with skills_read. Every agent that holds the skill follows it.";
export const READ_DESCRIPTION =
  "Gives a skill of the workspace's own whole, by its name: its description, instructions and other files (null for one that isn't text), and the agents that hold it. Without the right to configure the workspace, only a skill your agent holds.";

const configures = (rights: Rights) => rights.bundles.includes("configure");

/** What the person reads of a proposed skill beyond its input (`PlatformTool.shown`). */
export type SkillShown = {
  /** The agents that follow it once saved, by name, and by id (what the write checks again). */
  holders: string[];
  holderIds: string[];
  /** The proposing Job had read text from outside the workspace when it proposed. */
  steered: boolean;
  /** SKILL.md as it will be saved, from the description and instructions. */
  skillMd: string;
  /** A new skill that starts Private to the Job's person, as the Job used a restricted item. */
  startsPrivate?: true;
  /** A change: the skill's files when it was proposed (text null for a file that isn't text), and their fingerprint. */
  before?: { files: { path: string; text: string | null }[]; fingerprint: string };
};

type Pkg = typeof skillPackages.$inferSelect;
const decoder = new TextDecoder("utf-8", { fatal: true });
const asText = (content: Uint8Array): string | null => {
  try {
    return decoder.decode(content);
  } catch {
    return null;
  }
};

/** The workspace's own skill of that name the Job may read or change, with its files, or why not. */
async function ownSkill(
  db: Db | Tx,
  job: JobIdentity,
  rights: Rights,
  name: string,
  { lock = false, level = "view" }: { lock?: boolean; level?: AccessLevel } = {},
): Promise<{ pkg: Pkg; files: SkillFile[] } | string> {
  const query = db
    .select()
    .from(skillPackages)
    // Only one its person may open, or change for a change: a Job has their rights, a private one only in their own conversation (`accessible`).
    .where(
      and(
        eq(skillPackages.workspaceId, job.workspaceId),
        eq(skillPackages.name, name),
        accessible("skill", { db, ownerId: job.ownerId, job: { runId: job.runId } }, level),
      ),
    );
  const [pkg] = lock ? await query.for("update") : await query;
  // One its agent doesn't reach (`REACH`) is told where to turn, as of an agent, page or workflow.
  if (!pkg) return notThereFor(db, job, `There is no skill named ${name} here`);
  if (pkg.builtIn || pkg.pluginId !== null || pkg.community)
    return `${name} is a built-in, plugin or community skill: only the workspace's own skills are changed this way. Propose a new skill instead`;
  if (!configures(rights)) {
    // Held by the agent now and by the Job's snapshot, as its session's skills are (`engine/tooling.ts`): a skill given since isn't this Job's.
    const [held] = await db
      .select({ snapshot: runs.snapshot })
      .from(agentSkills)
      .innerJoin(runs, eq(runs.id, job.runId))
      .where(and(eq(agentSkills.agentId, job.agentId), eq(agentSkills.packageId, pkg.id)));
    if (!held || (held.snapshot && !held.snapshot.skills.some((k) => k.packageId === pkg.id)))
      return `Your agent doesn't hold ${name}: you may change only the skills it holds`;
  }
  const files = await db.select({ path: skillFiles.path, content: skillFiles.content }).from(skillFiles).where(eq(skillFiles.packageId, pkg.id));
  // A skill kept from an uninstalled plugin is named after the plugin, its files after the skill: changed whole, they'd be lost.
  if (files.some((f) => !f.path.startsWith(`${pkg.name}/`))) return `${name} keeps a plugin's layout: only a person can change it, in Skills`;
  // Its files go into the Job's answer or its card: a restricted one limits the Job and its conversation (`limitSkills`).
  await limitSkills(db, job.runId, [{ packageId: pkg.id }]);
  return { pkg, files };
}

/** The agents that hold it, but someone's private one: told to nobody but its owner's Jobs, and its own. */
async function holdersOf(db: Db | Tx, job: JobIdentity, packageId: string): Promise<{ holders: string[]; holderIds: string[] }> {
  const rows = await db
    .select({ id: agents.id, name: agents.name })
    .from(agentSkills)
    .innerJoin(agents, eq(agents.id, agentSkills.agentId))
    .where(and(eq(agentSkills.packageId, packageId), or(openAgent(jobReader(db, job)), eq(agents.id, job.agentId))))
    .orderBy(asc(agents.name), asc(agents.id));
  return { holders: rows.map((r) => r.name), holderIds: rows.map((r) => r.id) };
}

/** The package's files as the input writes them: SKILL.md, then its other files (kept when a change gives none). */
function filesOf(input: WriteInput, current: SkillFile[] | null): SkillFile[] {
  const prefix = `${input.name}/`;
  const enc = new TextEncoder();
  const others = input.files
    ? input.files.map((f) => ({ path: `${prefix}${f.path}`, content: enc.encode(f.text) }))
    : (current ?? []).filter((f) => f.path !== `${prefix}SKILL.md`);
  return [{ path: `${prefix}SKILL.md`, content: skillMd(input.name, input.description, input.instructions) }, ...others];
}

const mdOf = (input: WriteInput) => new TextDecoder().decode(skillMd(input.name, input.description, input.instructions));

/** Why the files can't be a package, in words for the agent, or null. */
function packageProblem(files: SkillFile[]): string | null {
  try {
    validatePackage(files);
    return null;
  } catch (err) {
    if (err instanceof PackageError) return sentence(err.say);
    throw err;
  }
}

/** Whether the Job's agent is its person's private agent. */
async function theirsAlone(db: Db | Tx, job: JobIdentity): Promise<boolean> {
  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, job.agentId), ownersAloneAt(agents.access), eq(agents.ownerId, job.ownerId)));
  return !!agent;
}

/** Why a new skill can't be proposed or saved, or null. */
async function createProblem(db: Db | Tx, job: JobIdentity, rights: Rights, input: WriteInput): Promise<string | null> {
  if (!input.forMe && !configures(rights)) return "A new skill goes to your own agent: only an agent that configures the workspace leaves it to none";
  if (await startsPrivate(db, job)) {
    if (!job.ownerId) return NO_PERSON;
    // A Private skill goes only on an agent its person alone opens: never on Stem, nor on one others use.
    if (input.forMe && !(await theirsAlone(db, job))) return configures(rights) ? `${OTHERS} Propose it with forMe false` : OTHERS;
  }
  if (input.name === PLATFORM_SKILL) return `${input.name} is taken: choose another name`;
  const [taken] = await db
    .select({ id: skillPackages.id })
    .from(skillPackages)
    .where(and(eq(skillPackages.workspaceId, job.workspaceId), eq(skillPackages.name, input.name)));
  return taken ? `There is a skill named ${input.name} already: change it (kind change), or choose another name` : null;
}

const ON_STEM =
  "Giving Stem a skill takes the permission Change workspace settings, which whoever approved this doesn't hold: nothing was saved. Propose it with forMe false instead";
const STEM_CHANGE =
  "Stem carries this skill: changing it takes the permission Change workspace settings, which whoever approved this doesn't hold. Nothing was saved";
const OTHERS = "This Job used a restricted item, so a new skill starts private to its person, and your agent works for others too: it goes on no such agent.";
const NO_PERSON = "This Job used a restricted item and works for nobody, so it writes no skill: a new one would start private to its person";
const HELD = {
  managers:
    "This Job used a table only managers can open, so it changes no skill others read: propose a new skill instead, which starts private to this Job's person",
  limited: "This Job used a restricted item, so it changes no skill others read: propose a new skill instead, which starts private to this Job's person",
} as const;

/** Whether a new skill the Job writes starts Private to its person: it used a restricted item, whose text it may carry (`sharedWriteHeld`). */
const startsPrivate = async (db: Db | Tx, job: JobIdentity) => (await sharedWriteHeld(db, job.runId)) !== null;

/** Why the Job may not change a Workspace skill, as a memory write others read is refused (`sharedWriteHeld`): its own limit on that skill alone holds nothing. */
async function changeHeld(db: Db | Tx, job: JobIdentity, pkg: Pkg): Promise<string | null> {
  if (!openToAll(pkg)) return null;
  const held = await sharedWriteHeld(db, job.runId, { itemType: "skill", itemId: pkg.id });
  return held ? HELD[held] : null;
}

/** `shown` of `skills_write`: what the card shows, or why it can't be proposed. Read from the workspace now. */
export async function writeShown(app: PlatformApp, job: JobIdentity, input: unknown, rights: Rights): Promise<SkillShown | string> {
  const given = input as WriteInput;
  const steered = await isSteered(app.db, job.runId);
  if (given.kind === "create") {
    const problem = (await createProblem(app.db, job, rights, given)) ?? packageProblem(filesOf(given, null));
    if (problem) return problem;
    const [me] = await app.db.select({ name: agents.name }).from(agents).where(eq(agents.id, job.agentId));
    const held = (await startsPrivate(app.db, job)) ? { startsPrivate: true as const } : {};
    return { holders: given.forMe ? [me!.name] : [], holderIds: given.forMe ? [job.agentId] : [], steered, skillMd: mdOf(given), ...held };
  }
  const found = await ownSkill(app.db, job, rights, given.name, { level: "edit" });
  if (typeof found === "string") return found;
  const held = await changeHeld(app.db, job, found.pkg);
  if (held) return held;
  const problem = packageProblem(filesOf(given, found.files));
  if (problem) return problem;
  return {
    ...(await holdersOf(app.db, job, found.pkg.id)),
    steered,
    skillMd: mdOf(given),
    before: {
      files: [...found.files].sort((a, b) => (a.path < b.path ? -1 : 1)).map((f) => ({ path: f.path, text: asText(f.content) })),
      fingerprint: fingerprintOf(found.files),
    },
  };
}

const CHANGED_SINCE =
  "The skill changed since you proposed this, and saving it would undo that change: nothing was saved. Read it again with skills_read, make your change in it and propose again";

const HELD_SINCE =
  "The agents that hold the skill changed since you proposed this, so the person didn't see who would follow it: nothing was saved. Propose it again";
const MAX_AGENT_SKILLS = 50;
const APPROVER = "Whoever approved this can no longer change the skill: nothing was saved. Propose it again";

/** Whether the person may change the skill now (`accessible`). */
const mayEdit = async (db: Db | Tx, userId: string, packageId: string) =>
  (
    await db
      .select({ id: skillPackages.id })
      .from(skillPackages)
      .where(and(eq(skillPackages.id, packageId), accessible("skill", { db, ownerId: userId }, "edit")))
  ).length > 0;

/** `skills_write`, run as an approved item: saves what the person approved, or refuses with nothing saved. */
export function writeSkill(
  app: PlatformApp,
  job: JobIdentity,
  input: unknown,
  rights: Rights,
  approved?: { by: string | undefined; shown: unknown },
): Promise<ToolResult> {
  const given = input as WriteInput;
  return inSpan(traces, "skills.write", { "dispand.job.id": job.runId }, errorKind, async () => {
    const result = await app.db.transaction(async (tx): Promise<ToolResult> => {
      if (!approved?.by) return { ok: false, error: "Nobody approved this skill: propose it again" };
      const shown = approved.shown as SkillShown | undefined;
      const by = { workspaceId: job.workspaceId, ownerId: job.ownerId, actor: { type: "job" as const, runId: job.runId }, jobId: job.runId };
      if (given.kind === "change") {
        const found = await ownSkill(tx, job, rights, given.name, { lock: true, level: "edit" });
        if (typeof found === "string") return { ok: false, error: found };
        const held = await changeHeld(tx, job, found.pkg);
        if (held) return { ok: false, error: held };
        // Applied as whoever approved it, who must still be able to change it.
        if (!(await mayEdit(tx, approved.by, found.pkg.id))) return { ok: false, error: APPROVER };
        // A skill Stem carries changes as Stem does.
        if ((await onStem(tx, found.pkg.id)) && !(await holdsAll(tx, job.workspaceId, approved.by, ["settings"]))) return { ok: false, error: STEM_CHANGE };
        if (!shown?.before || fingerprintOf(found.files) !== shown.before.fingerprint) return { ok: false, error: CHANGED_SINCE };
        // Every agent that follows it is one the card named: one given the skill since was never shown to the person.
        if ((await holdersOf(tx, job, found.pkg.id)).holderIds.join() !== shown.holderIds.join()) return { ok: false, error: HELD_SINCE };
        const files = filesOf(given, found.files);
        const { skills } = validatePackage(files);
        await tx.update(skillPackages).set({ description: given.description, updatedAt: new Date() }).where(eq(skillPackages.id, found.pkg.id));
        await store(tx, null, found.pkg.id, files, skills);
        await recordAudit(tx, {
          ...by,
          action: "skill.updated",
          resource: { type: "skill", id: found.pkg.id },
          details: { content: "changed", skillName: given.name, files: files.length },
        });
        return { ok: true, output: { id: found.pkg.id, name: given.name } };
      }
      const problem = await createProblem(tx, job, rights, given);
      if (problem) return { ok: false, error: problem };
      const files = filesOf(given, null);
      const { skills } = validatePackage(files);
      const packageId = newId("skillpkg");
      // The Job's person owns it, as what a Job makes is theirs; Private to them when the Job used a restricted item.
      const access = (await startsPrivate(tx, job)) ? ("private" as const) : ("workspace" as const);
      if (given.forMe && rights.stem && !(await holdsAll(tx, job.workspaceId, approved.by, ["settings"]))) return { ok: false, error: ON_STEM };
      await tx.insert(skillPackages).values({
        id: packageId,
        ownerId: job.ownerId || approved.by,
        workspaceId: job.workspaceId,
        name: given.name,
        description: given.description,
        access,
      });
      await store(tx, null, packageId, files, skills);
      await recordAudit(tx, {
        ...by,
        action: "skill.created",
        resource: { type: "skill", id: packageId },
        details: { skillName: given.name, files: files.length },
      });
      if (given.forMe) await giveToAgent(tx, job, by, packageId, given.name);
      return { ok: true, output: { id: packageId, name: given.name } };
    });
    // Live runner sessions follow the skill's new files, as a person's edit makes them.
    if (result.ok) await app.engine.narrowWorkspaceSessions(job.workspaceId, app.db);
    return result;
  });
}

/** A new skill joins the Job's agent, as an extra skill on one made from a template. */
async function giveToAgent(tx: Tx, job: JobIdentity, by: Parameters<typeof recordAgentUpdated>[1], packageId: string, name: string) {
  const [agent] = await tx.select().from(agents).where(eq(agents.id, job.agentId)).for("update");
  const held = await tx.select({ id: agentSkills.packageId }).from(agentSkills).where(eq(agentSkills.agentId, job.agentId));
  // The most an agent's form takes: past it, its person could no longer save the agent.
  if (held.length >= MAX_AGENT_SKILLS) throw new ORPCError("BAD_REQUEST", message("skills.agentFull", { max: MAX_AGENT_SKILLS }));
  await tx.insert(agentSkills).values({ agentId: job.agentId, packageId });
  // New standing instructions: a configuration write, so what a person let run unasked under strict permissions asks again.
  await tx
    .update(agents)
    .set({ revision: sql`${agents.revision} + 1` })
    .where(eq(agents.id, job.agentId));
  await recordAgentUpdated(tx, by, job.agentId, { access: "changed" });
  // The Job that made it holds it too, as a table it makes joins it (`platform/rights.ts`): it may correct it in the same conversation.
  // Only a Job that runs the agent as it was until now: it runs the agent's new revision then, so what its person let run
  // unasked under strict permissions asks again in it too. One that runs an older revision goes on as it was, without it.
  const [run] = await tx.select({ snapshot: runs.snapshot }).from(runs).where(eq(runs.id, job.runId)).for("update");
  if (run?.snapshot && run.snapshot.revision === agent!.revision)
    await tx
      .update(runs)
      .set({ snapshot: { ...run.snapshot, revision: agent!.revision + 1, skills: [...run.snapshot.skills, { packageId, name }] } })
      .where(eq(runs.id, job.runId));
}

/** `skills_read`: a skill of the workspace's own, whole, for the agent to change it. */
export function readSkillTool(app: PlatformApp, job: JobIdentity, input: unknown, rights: Rights): Promise<ToolResult> {
  return inSpan(traces, "skills.tool_read", { "dispand.job.id": job.runId }, errorKind, async () => {
    const found = await ownSkill(app.db, job, rights, (input as z.infer<typeof ReadInput>).name);
    if (typeof found === "string") return { ok: false, error: found };
    const { pkg, files } = found;
    const md = files.find((f) => f.path === `${pkg.name}/SKILL.md`);
    const mdText = md ? asText(md.content) : null;
    return {
      ok: true,
      output: {
        // Its id, so the read is kept as a limit of the Job when the skill is restricted (`limitUsed`).
        id: pkg.id,
        name: pkg.name,
        description: pkg.description,
        skillMd: mdText,
        files: files
          .filter((f) => f !== md)
          .sort((a, b) => (a.path < b.path ? -1 : 1))
          .map((f) => ({ path: f.path.slice(pkg.name.length + 1), text: asText(f.content) })),
        holders: (await holdersOf(app.db, job, pkg.id)).holders,
      },
    };
  });
}
