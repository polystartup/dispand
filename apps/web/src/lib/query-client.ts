import { ORPCError } from "@orpc/client";
import type { RouterClient } from "@orpc/server";
import type { Router } from "@dispand/domain";
import { type DefaultError, MutationCache, type MutationKey, QueryClient, type QueryClientConfig } from "@tanstack/react-query";
import { noteChangeRefused } from "./role-change.ts";

type Client = RouterClient<Router>;
/** An oRPC namespace (`"skills"`) or one of its procedures (`"skills.list"`): only those name a query's key, so the compiler refuses any other. */
type OrpcPath = { [N in Extract<keyof Client, string>]: N | `${N}.${Extract<keyof Client[N], string>}` }[Extract<keyof Client, string>];

/** What a plugin is made of, and what its setup and updates make: one list for every write that can change them. */
export const PLUGIN_WORK: OrpcPath[] = ["plugins", "skills", "tools", "agents", "tables", "triggers"];

/**
 * The queries (`orpc.<namespace>.key()`, or one procedure's: `"skills.list"`) a mutation makes
 * stale, by procedure: once it succeeds, the page reads them again. A procedure not listed makes
 * its own namespace stale, so a new mutation can't leave its own lists behind; list it here only
 * when it changes more than that. A mutation that fails reads nothing here unless `staleOnFailure`
 * names it: another screen that needs a read after a refusal asks for it (a setup that stopped half way).
 */
const makesStale: Partial<Record<OrpcPath, OrpcPath[]>> = {
  "plugins.install": PLUGIN_WORK,
  "plugins.setUp": PLUGIN_WORK,
  "plugins.update": PLUGIN_WORK,
  "plugins.resetOverride": PLUGIN_WORK,
  "plugins.addServer": ["plugins", "tools"],
  // The Inbox's Approval of the update goes with it.
  "plugins.resolveConflict": [...PLUGIN_WORK, "questions"],
  // A sync may change what a plugin entry holds, and every cached preview.
  "marketplaces.add": ["marketplaces", "plugins"],
  "marketplaces.sync": ["marketplaces", "plugins"],
  "marketplaces.remove": ["marketplaces", "plugins"],
  // An approved runner: only the list, which the approval page then waits on.
  "runners.approvePairing": ["runners.list"],
  // A runner's harnesses moved: the harnesses list names their runner.
  "runners.move": ["runners", "harnesses"],
  // Its triggers and memory follow it.
  // Who may open an agent, a trigger, a page, a workflow, a skill, a runner or a harness: what lists them, an agent's memory,
  // which opening it forgets, and an open workflow's schedule, which going Private gives its owner.
  "access.set": ["access", "agents", "triggers", "pages", "memories", "workflows.list", "workflows.get", "skills", "harnesses", "runners"],
  "agents.privateCopy": ["agents", "memories"],
  "agents.delete": ["agents", "triggers", "spending"],
  // An agent lists its tools and what each allows.
  "tools.create": ["tools", "agents"],
  "tools.update": ["tools", "agents"],
  "tools.delete": ["tools", "agents"],
  "tools.setActionEnabled": ["tools", "agents"],
  // A tick changes the conversation's setup card and its Inbox entry, no tool.
  "tools.tickSetupStep": ["tools.setupReadiness", "questions.setups", "questions.count"],
  // A manager's step sent: its card says whom it waits for, and the Inbox counts the Approval it opened.
  "tools.sendSetupStep": ["tools.setupReadiness", "questions.setups", "questions.count"],
  // Out of the Inbox and off the bell; the conversation stays as it is.
  "tools.postponeSetup": ["questions.setups", "questions.count"],
  // A person's own mailbox: its tool and their setup step, on the card, in the Inbox and on the bell.
  "tools.connectMailbox": ["tools", "questions.setups", "questions.count"],
  // A schema change: the table reads its fields, and rows hold the cells it changed.
  "fields.create": ["fields", "tables", "rows"],
  "fields.update": ["fields", "tables", "rows"],
  "fields.retype": ["fields", "tables", "rows"],
  "fields.reorder": ["fields", "tables", "rows"],
  "fields.delete": ["fields", "tables", "rows"],
  // A page holds its widgets, and a workflow's widgets go with it.
  "widgets.create": ["widgets", "pages"],
  "widgets.update": ["widgets", "pages"],
  "widgets.delete": ["widgets", "pages"],
  "workflows.create": ["workflows", "pages"],
  "workflows.setScheduleEnabled": ["workflows", "pages"],
  // People are read by the workspace and by the organization's directory.
  "workspace.holdAutomations": ["workspace.held", "questions", "spending.waits"],
  "workspace.releaseAutomations": ["workspace.held", "questions", "spending.waits", "triggers"],
  "workspace.removePerson": ["workspace", "organization"],
  "workspace.setRole": ["workspace", "organization"],
  "organization.assign": ["organization", "workspace"],
  "organization.unassign": ["organization", "workspace"],
  "organization.archiveMember": ["organization", "workspace"],
  "organization.disableTwoFactor": ["workspace"],
  "organization.restoreMember": ["organization", "workspace"],
  "organization.removeMember": ["organization", "workspace"],
  // The caller owns the organization no longer: its owner's reads would only be refused now.
  "organization.transferOwnership": ["workspace"],
  // Not the export's check, which reads the whole workspace again, and lets no copy be made meanwhile.
  "organization.confirm": ["organization.confirmation"],
  // The deleted one's own read would answer "not found" (and be retried) while its screen is still
  // open, so only the lists, and what went with it, are read again.
  "skills.delete": ["skills.list", "skills.closed"],
  "pages.delete": ["pages.list"],
  // Its dialog closes: the versions are read again when it next opens.
  "pages.restore": ["pages.list", "pages.get"],
  "tables.delete": ["tables.list"],
  "workflows.delete": ["workflows.list", "pages"],
  // What went with the acknowledged failure: its run's access, the failures and the Inbox's count, and its Audit row (which a
  // run's own list, stopped polling once the run ended, reads).
  "runs.acknowledge": ["runs.access", "runs.failures", "questions.count", "audit.list"],
  // A note marked read: the Updates, and its Audit row.
  "notes.markRead": ["notes.list", "audit.list"],
  // A Job started: its trigger's next fire, and the runs a trigger's widget lists.
  "jobs.start": ["jobs", "triggers", "runs.list", "runs.conversations"],
  // A limit set lets held work go on: the trigger list says "Waiting for a budget".
  "spending.setBudget": ["spending", "triggers"],
  "spending.setJobLimit": ["spending", "triggers"],
  // A top-up answers its Inbox item.
  "spending.topUp": ["spending", "questions"],
  // The workspace's save of its limits (several writes) is keyed by this one, and an agent's by `spending.setJobLimit`.
  "workspace.setCheckpoint": ["workspace.checkpoint", "spending"],
  // What the Inbox item's actions close or change, and the runs it names.
  // A setup card counts the conversation's waiting Questions; a page's request changes rows, which another request's card reads.
  "questions.answer": ["questions", "runs.conversations", "tools.setupReadiness", "rows"],
  "questions.answerTogether": ["questions", "runs.conversations", "tools.setupReadiness"],
  "questions.stopPageRequests": ["questions"],
  "questions.resumePageRequests": ["questions"],
  "questions.consent": ["questions", "runs.conversations"],
  "questions.letGoOn": ["questions", "runs"],
  "questions.stopJobLimit": ["questions", "runs"],
  // Stem's answer names its chat trigger, which its person may turn off, delete or make again.
  "triggers.create": ["triggers", "agents.assistant"],
  "triggers.update": ["triggers", "agents.assistant"],
  // It covers the accounts the page shows, on the tools its agent has: read again, a later tool, or the account connected in place of one, is shown too.
  "triggers.allowAccount": ["triggers", "agents.get", "tools.list"],
  "triggers.delete": ["triggers", "agents.assistant"],
  // Stem's commands follow its agent.
  "agents.update": ["agents", "assistantCommands"],
  // It makes an agent, its chat, the platform skill and the trigger of its weekly review.
  "agents.ensureAssistant": ["agents", "assistantCommands", "skills", "triggers"],
  // An uninstall also changes the Jobs of what it removed.
  "plugins.uninstall": [...PLUGIN_WORK, "jobs"],
  // Read again by `Dashboard` once the last queued layout is saved: a read between two saves would move a widget back.
  "widgets.saveLayout": [],
  // Read again by What waits once the write answers, without holding its confirmation on the reads (`WhatWaits.tsx`).
  "spending.stopJobs": [],
  "spending.dropItems": [],
  // The card holds the choice already (`ArtifactPart.tsx`), and the code never changes.
  "artifacts.setConsent": [],
  // Read again by its dialog, whatever the answer, without holding it open on the reads (`MoveEntry.tsx`).
  "memories.move": [],
};

/**
 * What to read again after a failure too: the mutation may have applied in part, or have found its list already out of
 * date. Only that list: a failed read of the namespace's access checks would replace the page, and the error with it.
 */
const staleOnFailure: Partial<Record<OrpcPath, OrpcPath[]>> = {
  "runs.stop": ["runs.list", "runs.closed"],
  // The action's input changed since the page read it: the limits are set on the one it has now.
  "agents.setToolLimits": ["agents.toolAsk"],
  // Already revoked, from another window: the list says so.
  "accessTokens.revoke": ["accessTokens.list"],
  // A tool someone else changed since its page opened: opened again, it is the one saved now.
  "tools.update": ["tools.list"],
  "tools.authorize": ["tools.list", "tools.get"],
  // On a tool of private accounts, why the person's own listing failed is on their account.
  "tools.refresh": ["tools.list"],
  // Maybe another version came in since the dialog opened: choosing again is then among those there are now.
  "pages.restore": ["pages.versions", "pages.get"],
  "tools.fillSettings": ["tools.list", "tools.get"],
  // A step its agent took back meanwhile.
  "tools.tickSetupStep": ["tools.setupReadiness", "questions.setups"],
  // A manager's step sent from another window, or done meanwhile.
  "tools.sendSetupStep": ["tools.setupReadiness", "questions.setups"],
  // A tool's, or a trigger's on hold with more waiting than the dialog said.
  "plugins.resetOverride": ["tools.list", "triggers.list"],
  // Turned off, released or deleted meanwhile by someone else, or more wait on it.
  "triggers.hold": ["triggers.list"],
  "triggers.release": ["triggers.list"],
  "triggers.dropWaiting": ["triggers.list"],
  // Turned off, changed or deleted on hold: more wait on it than was said.
  "triggers.update": ["triggers.list"],
  "triggers.delete": ["triggers.list"],
  // An entry an agent rewrote since it was opened: opened again, it shows the words Accept would take.
  "memories.accept": ["memories.list"],
  "workspace.revokeInvitation": ["workspace.invitations"],
  // An entry rewritten since its edit started: Cancel then shows it as it is now.
  "memories.write": ["memories.list"],
  // A skill changed since its file was opened: Cancel then shows its files as they are now.
  "skills.setFile": ["skills.get"],
  // A write of a set that went out in part, or that found a budget already changed.
  "spending.setBudget": ["spending", "triggers"],
  "spending.setJobLimit": ["spending", "triggers"],
  "spending.setTimeZone": ["spending"],
  "workspace.setCheckpoint": ["workspace.checkpoint", "spending"],
  // An Inbox item another person already answered.
  "spending.topUp": ["questions", "spending"],
  "questions.acknowledge": ["questions"],
  "questions.mute": ["questions"],
  "questions.answer": ["runs.conversations", "rows"],
  "questions.answerTogether": ["runs.conversations"],
  "questions.consent": ["runs.conversations"],
  "questions.letGoOn": ["questions", "runs"],
  "questions.stopJobLimit": ["questions", "runs"],
};

/** The queries to read again after the mutation with this key; oRPC's keys are `[[namespace, procedure], { type: "mutation" }]`. */
export function staleQueries(key: MutationKey | undefined): string[] {
  const path = key?.[0];
  if (!Array.isArray(path) || path.length < 2) return [];
  return makesStale[path.join(".") as OrpcPath] ?? [String(path[0])];
}

/** A failed query is asked again up to three times, TanStack's default, unless the server refused it: a 4xx answers the same again. */
const retry = (failures: number, error: DefaultError) => failures < 3 && !(error instanceof ORPCError && error.status >= 400 && error.status < 500);

/** Reads again the queries under each of `paths` (`"tables"`, or `"skills.list"`). */
export const invalidatePaths = (client: QueryClient, paths: string[]) =>
  Promise.all(paths.map((path) => client.invalidateQueries({ queryKey: [path.split(".")] })));

/** Drops what was read of a run once the server refuses it: nothing of it may stay, its title in the sidebar included. The refusal itself, read from `runs.access`, stays. */
export function forgetRun(client: QueryClient, runId: string) {
  client.removeQueries({
    predicate: ({ queryKey: [path, options] }) =>
      (options as { input?: { runId?: string } } | undefined)?.input?.runId === runId && !(Array.isArray(path) && path.join(".") === "runs.access"),
  });
  // Off screen or offline, a list is read again later only: its row goes now.
  for (const list of client.getQueryCache().findAll({ queryKey: [["runs", "conversations"]] })) {
    const rows = list.state.data as { id: string }[] | undefined;
    // The data alone: one that failed still says so.
    if (rows) list.setState({ ...list.state, data: rows.filter((row) => row.id !== runId) });
  }
  // An agent's list in the sidebar (`runs.list`), a page or pages of it, the same.
  for (const list of client.getQueryCache().findAll({ queryKey: [["runs", "list"]] })) {
    const data = list.state.data as { id: string }[] | { pages: { id: string }[][] } | undefined;
    const kept = (rows: { id: string }[]) => rows.filter((row) => row.id !== runId);
    if (Array.isArray(data)) list.setState({ ...list.state, data: kept(data) });
    else if (data?.pages) list.setState({ ...list.state, data: { ...data, pages: data.pages.map(kept) } });
  }
  void invalidatePaths(client, ["runs.conversations", "runs.list"]);
}

/**
 * The page's query client: every mutation that succeeds reads again what it made stale (`makesStale`),
 * before its own callbacks run; one in `staleOnFailure` does so after a failure too, without waiting.
 */
export function createQueryClient(config: QueryClientConfig = {}): QueryClient {
  const client: QueryClient = new QueryClient({
    ...config,
    defaultOptions: { ...config.defaultOptions, queries: { retry, ...config.defaultOptions?.queries } },
    mutationCache: new MutationCache({
      // A dry run (a preview of a field's new type) changes nothing.
      onSuccess: (_data, variables, _context, mutation) =>
        (variables as { dryRun?: boolean } | undefined)?.dryRun ? undefined : invalidatePaths(client, staleQueries(mutation.options.mutationKey)),
      // Not awaited: what went wrong shows at once, however long the read takes.
      onError: (error, variables, _context, mutation) => {
        // A refused preview loses nothing.
        if (!(variables as { dryRun?: boolean } | undefined)?.dryRun) noteChangeRefused(error);
        const [path] = mutation.options.mutationKey ?? [];
        if (Array.isArray(path)) void invalidatePaths(client, staleOnFailure[path.join(".") as OrpcPath] ?? []);
      },
    }),
  });
  return client;
}
