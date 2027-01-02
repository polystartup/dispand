import { z } from "zod";
import type { EventActor } from "../db/schema.ts";

// What an Audit row may hold. The structure is the redaction: an action is one of a
// closed list, and details are a strict object of ids, names, counts, kinds and a budget's
// amounts, prices and time zone (a person's own settings), so a row has no place for a value, a
// prompt, a message, an answer, a URL or an error's words.

/** Every action a row records. A new one goes here and in the Audit page's words in the same change. */
export const AUDIT_ACTIONS = [
  "job.created",
  "job.queued",
  "job.started",
  "job.grantIssued",
  // A paused personal step moved from its subscriber's ended enrollment to their new one of the same CLI on the same runner (`engine/re-enroll.ts`).
  "job.subscriptionMoved",
  "job.paused",
  "job.turn",
  "job.turnInterrupt",
  "job.reopened",
  "job.chatSelection",
  "job.woken",
  "job.steered",
  "job.managersOnly",
  "job.waiting",
  // A Job's wait (`engine/waits.ts`): met, past its deadline, or ended with its Job.
  "job.waitMet",
  "job.waitTimedOut",
  "job.waitUnmet",
  "job.waitEnded",
  // A person moved a Job's wait's deadline (`runs.changeDeadline`).
  "job.waitDeadline",
  "job.finished",
  "job.failed",
  "job.skipped",
  "job.failureAcknowledged",
  // A person accepted a Job whose Done when's check still failed at the end of its tries (`engine/check-tries.ts`): never proof.
  "job.acceptedWithoutProof",
  "job.checkMoreTries",
  "job.checkRunAgain",
  // The agent a trigger names sent its Job back with guidance at the end of its tries, or left it to its person (`engine/check-decider.ts`).
  "job.checkSentBack",
  "job.decisionLeft",
  "job.checkNow",
  // Its person added context to a running Job (`Engine.addContext`): the message's id, never its words.
  "job.contextAdded",
  // A person marked a note a Job left them read (`notes/notes.ts`): the note's id, never its words.
  "note.read",
  "job.rerun",
  "case.kept",
  "case.deleted",
  "cases.ran",
  "checkpoint.reached",
  "checkpoint.answered",
  "question.asked",
  "question.answered",
  "question.awaitingConsent",
  "question.consented",
  "question.expired",
  "question.refused",
  "question.rerouted",
  "question.unanswered",
  "consult.asked",
  "consult.ended",
  // A helper a Job's CLI started inside its session, and its end (`engine/helpers.ts`): its id and how it ended, never what it was asked or wrote.
  "helper.started",
  "helper.ended",
  "helper.stop",
  "conversation.shared",
  "conversation.unshared",
  "conversation.stepTicked",
  "conversation.stepUnticked",
  "conversation.stepDeclined",
  "conversation.setupPostponed",
  "platform.call",
  "tool.call",
  "tool.uncertain",
  "tool.settled",
  // A Job's git push Dispand staged for publish_branch, and the staging it replaced (`git/push.ts`): ids and counts only.
  "tool.pushStaged",
  "tool.moved",
  "poll.run",
  "poll.itemRetried",
  "event.recorded",
  "table.imported",
  "memory.written",
  "agent.updated",
  "agent.accessChanged",
  "agent.deleted",
  "harness.created",
  "harness.updated",
  "harness.deleted",
  "skill.created",
  "skill.updated",
  "skill.accessChanged",
  "skill.deleted",
  "tool.created",
  "tool.updated",
  "tool.deleted",
  "tool.signedIn",
  "tool.accessChanged",
  "trigger.created",
  "trigger.updated",
  "trigger.accessChanged",
  "trigger.deleted",
  "trigger.urlReplaced",
  "trigger.workflowSchedule",
  "trigger.held",
  "trigger.released",
  "trigger.dropped",
  "trigger.takenAgain",
  "webhook.received",
  "table.updated",
  "page.renamed",
  "page.deleted",
  "page.used",
  "page.restored",
  "page.accessChanged",
  "page.requestWithdrawn",
  "page.requestsStopped",
  "page.requestsResumed",
  "workflow.accessChanged",
  "workflow.deleted",
  "workflow.runsStopped",
  "plugin.installed",
  "plugin.updated",
  "plugin.uninstalled",
  "plugin.decided",
  "plugin.nativeGranted",
  "plugin.nativeApproved",
  "plugin.nativeWanted",
  "plugin.nativeDeclined",
  "plugin.nativeDeclineCleared",
  "plugin.unscanned",
  "plugin.autoUpdated",
  "plugin.autoOn",
  "plugin.autoOff",
  "plugin.notesRead",
  "setup.exported",
  "workspace.created",
  "workspace.renamed",
  "workspace.runnerRegistered",
  "workspace.runnerRenamed",
  "workspace.runnerRevoked",
  "workspace.runnerAccessChanged",
  "workspace.runnerPairingRefused",
  "workspace.runnerPairingDeclined",
  "workspace.runnerWaitStopped",
  "workspace.harnessMoved",
  "workspace.subscriptionEnrolled",
  "workspace.subscriptionEnded",
  "workspace.memberRemoved",
  "workspace.memberAssigned",
  "workspace.organizationMemberRemoved",
  "workspace.ownershipTransferred",
  "workspace.personArchived",
  "workspace.personPurged",
  "workspace.personRestored",
  "workspace.retentionChanged",
  "workspace.organizationRenamed",
  "workspace.deleted",
  "workspace.held",
  "workspace.released",
  "workspace.readying",
  "workspace.readyingEnded",
  "workspace.exported",
  "workspace.imported",
  "workspace.automationsHeld",
  "workspace.automationsReleased",
  "workspace.strictPermissionsSwitched",
  "workspace.checkpointChanged",
  "workspace.filesLimitChanged",
  "workspace.releaseNotesOn",
  "workspace.releaseNotesOff",
  "workspace.contentRemoved",
  "workspace.invited",
  "workspace.invitationRevoked",
  "workspace.invitationAccepted",
  "team.created",
  "team.updated",
  "team.deleted",
  "profile.updated",
  "profile.passwordReset",
  "profile.twoFactorEnabled",
  "profile.twoFactorDisabled",
  "profile.signedIn",
  "profile.signedOut",
  "profile.passwordChanged",
  "profile.providerLinked",
  "profile.providerUnlinked",
  "budget.set",
  "budget.warned",
  "budget.reached",
  "budget.answered",
  "budget.stopped",
  "budget.resumed",
  "budget.jobLimitReached",
  "budget.jobLimitAnswered",
  "connector.granted",
  "connector.revoked",
  "audit.downloaded",
  "token.created",
  "token.revoked",
  "token.ended",
  // One an earlier or later version recorded, of a workspace loaded from its archive (`imports/`): its name is the details' `action`.
  "audit.earlier",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** What happened to a person's own account: for the managers who read the Audit themselves, never for an agent. */
export const ACCOUNT_ACTIONS = [
  "profile.passwordReset",
  "profile.twoFactorEnabled",
  "profile.twoFactorDisabled",
  "profile.signedIn",
  "profile.signedOut",
  "profile.passwordChanged",
  "profile.providerLinked",
  "profile.providerUnlinked",
] as const satisfies AuditAction[];

/** An action's family: what comes before its dot (`job` for `job.created`). */
export const AUDIT_FAMILIES = [...new Set(AUDIT_ACTIONS.map((a) => a.slice(0, a.indexOf("."))))] as [string, ...string[]];

/** The identity providers a person may sign in with (`createAuth`'s `providers`), by the id their `account` rows hold. */
export const PROVIDER_IDS = ["oidc", "google", "microsoft"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** What a row is about. */
export const AUDIT_RESOURCES = [
  "job",
  "case",
  "root",
  "question",
  "consult",
  "tool",
  "skill",
  "trigger",
  "poll",
  "table",
  "row",
  "field",
  "agent",
  "harness",
  "proposal",
  "plugin",
  "marketplace",
  "memory",
  "artifact",
  "page",
  "workspace",
  "user",
  "budget",
  "connector",
  "workflow",
  "team",
  "token",
] as const;
export type AuditResource = (typeof AUDIT_RESOURCES)[number];

export const AUDIT_RESULTS = ["ok", "refused", "failed"] as const;
export type AuditResult = (typeof AUDIT_RESULTS)[number];

/**
 * Who did it: a person, a Job, or an agent's unattended work outside a Job (a trigger's firing,
 * a poll). `scheduler` is on retention's rows (a purge, content removed) and older rows that name no agent. A workflow step never writes a row.
 */
export type AuditActor = Exclude<EventActor, { type: "step" }> | { type: "agent"; agentId: string } | { type: "scheduler" };

/** A server-made id (or a built-in kind used as one). */
export const AuditId = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
/** A name as it was then (an agent's, a tool's): cut at the cap by the writer. */
const id = AuditId;
const name = z.string();
/** A kind: a short code, never words. */
const kind = z.string().regex(/^[a-z0-9_.-]{1,64}$/);
const n = z.number().int().nonnegative();
/** A kind of setting a save changed, absent when it didn't: never what it was or became. */
const changed = z.enum(["changed"]);
/** An amount in cents: a limit, a spend, a top-up. */
const cents = n;
/** A model's rate in millionths of a dollar, as the price list keeps it. */
const price = n;
/** An IANA time zone's name (`Europe/Paris`, `UTC`), one `Intl` knows: never an offset or an abbreviation. */
const timeZone = z
  .string()
  .max(64)
  .refine((zone) => {
    if (zone !== "UTC" && !/^[A-Za-z][^/]*\//.test(zone)) return false;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  });

/** The details a row may carry; any other key is refused. */
export const AuditDetails = z
  .strictObject({
    userId: id,
    /** A deleted workspace, in the rows its siblings keep (`workspace.deleted`). */
    workspaceId: id,
    agentId: id,
    harnessId: id,
    runnerId: id,
    triggerId: id,
    rootId: id,
    questionId: id,
    /** A Job's wait and its kind (`engine/waits.ts`): `time`, `linked`, `event` or `row`. */
    waitId: id,
    waitKind: kind,
    // The wait a new one replaced, in the same turn.
    replaces: id,
    /** How a wait's filters compare, each its op only: never the field or path it names, nor the value. */
    waitFilters: z.array(z.string().max(300)).max(20),
    /** How many "Fields agents may filter on" a webhook or poll trigger's save set, never the paths. */
    filterFields: n,
    consultedJobId: id,
    /** The failed Job a Job runs again (`job.rerun`). */
    rerunOfJobId: id,
    /** The Job whose write a declined Take next row was (`job.skipped`): a Job reads the row only if it may read that one. */
    writerJobId: id,
    /** A note a Job left its person (`platform.call` of `notes_leave`, `note.read`). */
    noteId: id,
    /** A person's message added to a running Job (`job.contextAdded`). */
    messageId: id,
    /** The Approvals a person answered in one go: the same id on each one's `question.answered`. */
    batch: id,
    proposalId: id,
    toolId: id,
    tableId: id,
    rowId: id,
    eventId: id,
    memoryId: id,
    /** A file a Job read (`files_read`). */
    attachmentId: id,
    /** A Job's helper (`helper.started`, `helper.ended`), by Dispand's id for it. */
    helperId: id,
    /** A push a Job staged (`tool.pushStaged`), and the one it replaced for the same branch. */
    stagedPushId: id,
    replacedPushId: id,
    /** A personal action's grant and the enrollment it spends (`runners/grants.ts`); a connector conversation's grant (`connector/`). */
    grantId: id,
    enrollmentId: id,
    /** A step its agent asked of a conversation's person (`setup_steps`). */
    setupStepId: id,
    /** A plugin's agent, tool or trigger a decision is about. */
    elementId: id,
    /** A schedule taken over (`owner`), or put on or taken off the workspace's model key (`workspaceKey`): `runners/grants.ts`. */
    owner: changed,
    workspaceKey: z.enum(["on", "off"]),
    agentName: name,
    harnessName: name,
    runnerName: name,
    triggerName: name,
    toolName: name,
    /** A plugin's name as it was then. */
    pluginName: name,
    /** The version a plugin's update installed, as its manifest names it (`plugin.updated`, `plugin.autoUpdated`). */
    version: name,
    /** A connector grant's client, by the label Dispand gave it (`connector/`): never its URL. */
    clientLabel: name,
    /** An access token's name and its read groups in one string (`jobs,rows`) (`tokens/`): never the token or its digest. */
    tokenName: name,
    groups: z.string().regex(/^[a-z]+(,[a-z]+)*$/),
    /** A skill package's name. */
    skillName: name,
    tableName: name,
    /** The element's field a decision is about: its name, never its value. */
    field: name,
    causeKind: kind,
    firing: kind,
    questionKind: kind,
    decision: kind,
    answeredBy: kind,
    outcome: kind,
    /** How a Job's runner check ended (`job.finished`, `job.failed`): `passed`, `failed`, `timed_out`, `not_run`, `lost`, `cut`, `stopped`. */
    check: kind,
    /** How GitHub's checks read after it ended (`job.finished`, `job.failed`): `passed`, `failed`, `not_run`, `stopped`, `running`. */
    githubCheck: kind,
    /** How Dispand answered a tool server's confirmation request during a call (`tool.call`, and `poll.run`, which only declines): `accepted` or `declined`. */
    confirmation: kind,
    /** Whether a person was asked about a tool's call (`tool.call`); absent on a refused call, and on rows from before it was kept. */
    personAsked: z.enum(["yes", "no"]),
    /** `job.paused` at a budget: `budget`, `jobLimit` at its limit per Job, or `planLimit` at its person's own plan limit, or at a runner's login's (`scope` `runner`, `runnerId`); `token.ended`: `accessLost`. `move`: its session, in no turn, ended as its workspace got ready to move. */
    reason: kind.or(z.enum(["jobLimit", "planLimit", "accessLost"])),
    operation: kind,
    /** A budget's or a limit per Job's subject: `workspace`, `agent`, `trigger` or `job` (a memory's: `workspace`, `table`, `agent`, `person`; a trigger's: `agent`, when the chat its agent opens on has other instructions). */
    scope: kind,
    /** How it ended or stands now: `on` or `off` for strict permissions, for polls reading an action or for a trigger a page switched, `on` for a chat with instructions that people can only now start. */
    status: kind,
    /** Whether only managers open a table from now on (`table.updated`). */
    managersOnly: z.boolean(),
    /** A workspace role given: `manager`, `member` or `reader`. */
    role: kind,
    elementKind: kind,
    /** A harness's kind (`claude-code`, `anthropic`). */
    harnessKind: kind,
    // What an edit of an agent, a harness, a skill, a tool or a plugin changed, for who reads the Audit.
    /** An agent's instructions, a harness's own or a chat trigger's. */
    instructions: changed,
    /** An agent's model choice, saved: Fixed or Match tags, and how many tags each group holds (never which, but for its counts). */
    modelMode: z.enum(["fixed", "tags"]),
    classTags: n,
    providerTags: n,
    billingTags: n,
    harnessTags: n,
    /** What an agent was given or had taken (skills, tools, native plugins, tables, rights, whom it consults), or the tools a skill requires. */
    /** On an `agent.deleted` or a `skill.deleted`: who it was open to then, `private` or `workspace`, which decides who reads of it from now on (`openAgents`, `audit/list.ts`); on a `tool.deleted`, `custom` when it was (`closedAccount`). */
    access: changed.or(z.enum(["private", "workspace", "custom"])),
    /** Which actions run without asking: of the tool `toolId`, of a tool for every agent, of a CLI (`harnessKind`), or a harness's permission mode. */
    permissions: changed,
    /** Whether polls may read an action of the tool (`toolId`, with the action's name in `action` and the choice, `on` or `off`, in `status`). */
    polls: changed,
    /** What a skill says, the native version of a plugin, or the version of its own server a tool is. */
    content: changed,
    /** Where a harness's model or a tool is. */
    address: changed,
    /** A harness's saved key, erased as its owner lost access (`endPrivateServing`). */
    apiKey: changed,
    /** A trigger's kind (`manual`, `schedule`, `primitive`, `poll`): never its config. */
    triggerKind: kind,
    /** A generated artifact's format (`html`, `svg`). */
    format: kind,
    /** A harness's limit of sessions working at once, after a change of it (`harness.updated`). */
    maxWorking: n,
    /** What a plugin's install made and its uninstall removed, by kind (`plugin.installed`, `plugin.uninstalled`), and what the uninstall kept as the owner's own. */
    skills: n,
    tools: n,
    agents: n,
    tables: n,
    triggers: n,
    kept: n,
    /** What a person's removal did with what they owned (`workspace/hand-over.ts`): `to` someone (`to`), or `delete` the private ones; how many of each kind went to them, and how many private ones it deleted. */
    handOver: kind,
    schedules: n,
    deletedAgents: n,
    deletedTriggers: n,
    pages: n,
    deletedPages: n,
    deletedWorkflows: n,
    /** What stayed the person's, by kind; of those, the private ones a remover without Oversee couldn't touch (the rest name a table only managers open). */
    leftAgents: n,
    leftTriggers: n,
    leftSchedules: n,
    leftPrivateAgents: n,
    leftPrivateTriggers: n,
    leftPages: n,
    leftPrivatePages: n,
    leftWorkflows: n,
    leftPrivateWorkflows: n,
    /** Of those left, the Custom ones (open to their lists still). */
    leftCustomAgents: n,
    leftCustomTriggers: n,
    leftCustomPages: n,
    leftCustomWorkflows: n,
    /** What an export of the setup (`setup.exported`) carried beside those, what it left behind, and its values that look like a key. */
    workflows: n,
    leftBehind: n,
    flagged: n,
    /** What a plugin's update (`plugin.updated`) found: definitions the new version adds (offered, made from Set up), elements it drops and removed; `kept` is the dropped ones left as the owner's own. */
    added: n,
    dropped: n,
    /** The workspace's checkpoint before and after (`workspace.checkpointChanged`), in Jobs. */
    checkpointBefore: n,
    checkpointAfter: n,
    /** The organization's files limit before (absent for no limit) and after (`workspace.filesLimitChanged`), in MiB. */
    filesLimitMibBefore: n,
    filesLimitMibAfter: n,
    /** What Stem's reading of a plugin's version had to judge (`plugin.notesRead`): the uses of what changed. */
    uses: n,
    /** The fixes Stem drafted that were asked of their people as their version installed (`plugin.updated`, `plugin.notesRead`). */
    asked: n,
    item: n,
    items: n,
    jobs: n,
    /** Cases past their time that retention deleted (`workspace.contentRemoved`), or that a person ran (`cases.ran`). */
    cases: n,
    fields: n,
    events: n,
    found: n,
    /** The memory entries an `agent.deleted` erased, removed ones too: the agent's own, and those people kept with it, never whose. */
    memories: n,
    // What an export holds (`workspace.exported`), and what it was made for.
    purpose: z.enum(["move", "backup"]),
    people: n,
    rows: n,
    /** Or how many a skill holds once saved (`skills_write`), or a staged push changes (`tool.pushStaged`). */
    files: n,
    /** The new commits of a staged push (`tool.pushStaged`). */
    commits: n,
    /** The commits a staged push replaces, when it rewrites a branch Dispand published (`tool.pushStaged`). */
    replacesCommits: n,
    /** A staged push for the repository's default branch, by an agent a person let push there (`tool.pushStaged`). */
    defaultBranch: z.boolean(),
    messages: n,
    privateMemories: n,
    /** How many searches a skill directory search sent (`skills_search`): never their words. */
    queries: n,
    /** A size in bytes. */
    bytes: n,
    /** A platform tool's name. */
    tool: kind,
    /** A tool's action name. */
    action: name,
    /** Whom an escalation reached, and whom it left, by id (`engine/routing.ts`); its hop's number is `hop`, why it went there `reason` (`passed` or `taken` when a person moved it). */
    to: id,
    from: id,
    hop: n,
    /** How many people an escalation reached in all. */
    hops: n,
    // A budget's rows (`budget.*`) and a pause at one. Amounts are a person's own settings, never content.
    // `limit` on a `tool.call`: a limit on the action let the call run unasked, or refused it (`rule`: which, by its place in the list; never what it says).
    limit: cents.or(z.enum(["allowed", "refused"])),
    rule: n,
    spent: cents,
    /** Of `spent`, what plan logins used: subscription use, never an estimate. */
    subscriptionUse: cents,
    /** A `budget.set`'s amount before and after; absent for none (no budget, or removed). */
    before: cents,
    after: cents,
    topUp: cents,
    /** What the next call could cost: the room a reached budget lacked. */
    reserve: cents,
    /** A `budget.set` of a model's prices (`model` on `harnessId`): its four rates after, and before. */
    inputPrice: price,
    outputPrice: price,
    cacheReadPrice: price,
    cacheWritePrice: price,
    inputPriceBefore: price,
    outputPriceBefore: price,
    cacheReadPriceBefore: price,
    cacheWritePriceBefore: price,
    /** A model's id as its harness names it. */
    model: name,
    /** What a `budget.set` changed; `plan-limit` too when a person continued past theirs (`budget.answered`) or it let work go on (`budget.resumed`). */
    setting: z.enum(["budget", "job-limit", "time-zone", "price", "plan-limit"]),
    /** A `plan-limit`'s window (its minutes, and its model's name), and its share in percent, absent once removed: its person's alone to read (`ownRows`), but a runner's login's (`scope` `runner`, `runnerId`), the workspace's. The window alone in a `job.paused` at one. */
    window: name,
    percent: n,
    period: z.enum(["day", "month"]),
    /** The budget time zone, and a `budget.set`'s former one. */
    timeZone,
    timeZoneBefore: timeZone,
    /** Who turned a person's two-factor on or off: themself, or their organization's owner; who revoked an access token: its person, or a manager. */
    by: z.enum(["self", "owner", "manager"]),
    /** A workspace team's name, its former one on a rename, and who a change added and removed: counts first, as long lists of ids are dropped (`MAX_DETAILS`). */
    teamName: name,
    previousName: name,
    peopleAdded: n,
    peopleRemoved: n,
    addedUserIds: z.array(id),
    removedUserIds: z.array(id),
    /** The permissions (`PERMISSIONS`, by their key) a team was given or lost on the teams and permissions page. */
    permissionsAdded: z.array(name).max(50),
    permissionsRemoved: z.array(name).max(50),
    /** The identity provider a person linked or unlinked: which one, never who they are there. */
    provider: z.enum(PROVIDER_IDS),
    /** Why paused work went on (`budget.resumed`). */
    why: z.enum(["reset", "top-up", "raise", "removal", "continue"]),
    /** How a budget's or a limit per Job's item was answered. */
    answer: z.enum(["topped-up", "waited", "muted", "let-go-on", "stopped", "reset", "raised", "removed", "continue"]),
  })
  .partial();
export type AuditDetails = z.infer<typeof AuditDetails>;

/** Details in cents, and in millionths of a dollar: the page shows them as money. */
export const AUDIT_CENTS = ["limit", "spent", "subscriptionUse", "before", "after", "topUp", "reserve"] as const satisfies readonly (keyof AuditDetails)[];
export const AUDIT_PRICES = [
  "inputPrice",
  "outputPrice",
  "cacheReadPrice",
  "cacheWritePrice",
  "inputPriceBefore",
  "outputPriceBefore",
  "cacheReadPriceBefore",
  "cacheWritePriceBefore",
] as const satisfies readonly (keyof AuditDetails)[];
