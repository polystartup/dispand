import { ORPCError } from "@orpc/client";
import { type DefaultError, MutationCache, type MutationKey, QueryClient, type QueryClientConfig } from "@tanstack/react-query";

/** What a plugin is made of, and what its setup and updates make: one list for every write that can change them. */
export const PLUGIN_WORK = ["plugins", "skills", "tools", "agents", "tables", "triggers"];

/**
 * The queries (`orpc.<namespace>.key()`, or one procedure's: `"skills.list"`) a mutation makes
 * stale, by procedure: once it succeeds, the page reads them again. A procedure not listed makes
 * its own namespace stale, so a new mutation can't leave its own lists behind; list it here only
 * when it changes more than that. A mutation that fails reads nothing here unless `staleOnFailure`
 * names it: another screen that needs a read after a refusal asks for it (a setup that stopped half way).
 */
const makesStale: Record<string, string[]> = {
  "plugins.install": PLUGIN_WORK,
  "plugins.setUp": PLUGIN_WORK,
  "plugins.update": PLUGIN_WORK,
  "plugins.resetOverride": PLUGIN_WORK,
  // The Inbox's Approval of the update goes with it.
  "plugins.resolveConflict": [...PLUGIN_WORK, "questions"],
  // A sync may change what a plugin entry holds, and every cached preview.
  "marketplaces.add": ["marketplaces", "plugins"],
  "marketplaces.sync": ["marketplaces", "plugins"],
  "marketplaces.remove": ["marketplaces", "plugins"],
  // A new runner: only the list. Add Runner shows the code once this read ends, not after the setup's.
  "runners.create": ["runners.list"],
  // A runner's harnesses moved: the harnesses list names their runner.
  "runners.move": ["runners", "harnesses"],
  // A harness's budget and prices are listed with it: a repointed one drops its price.
  "harnesses.create": ["harnesses", "spending"],
  "harnesses.update": ["harnesses", "spending"],
  "harnesses.delete": ["harnesses", "spending"],
  // An agent lists its tools and what each allows.
  "tools.create": ["tools", "agents"],
  "tools.update": ["tools", "agents"],
  "tools.delete": ["tools", "agents"],
  "tools.setActionEnabled": ["tools", "agents"],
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
  "workspace.removePerson": ["workspace", "organization"],
  "organization.assign": ["organization", "workspace"],
  "organization.unassign": ["organization", "workspace"],
  "organization.archiveMember": ["organization", "workspace"],
  "organization.restoreMember": ["organization", "workspace"],
  "organization.removeMember": ["organization", "workspace"],
  // The caller owns the organization no longer: its owner's reads would only be refused now.
  "organization.transferOwnership": ["workspace"],
  // The deleted one's own read would answer "not found" (and be retried) while its screen is still
  // open, so only the lists, and what went with it, are read again.
  "skills.delete": ["skills.list"],
  "pages.delete": ["pages.list"],
  "tables.delete": ["tables.list"],
  "workflows.delete": ["workflows.list", "pages"],
  // Its own read is set from the answer, and a read between two autosaves would move the editor back.
  "workflows.update": ["workflows.list"],
  // What went with the acknowledged failure: its run's access, the failures and the Inbox's count, and its Audit row (which a
  // run's own list, stopped polling once the run ended, reads).
  "runs.acknowledge": ["runs.access", "runs.failures", "questions.count", "audit.list"],
  // A Job started: its trigger's next fire, and the runs a trigger's widget lists.
  "jobs.start": ["jobs", "triggers", "runs.list"],
  // A limit set lets held work go on: the trigger list says "Waiting for a budget".
  "spending.setBudget": ["spending", "triggers"],
  "spending.setJobLimit": ["spending", "triggers"],
  // A top-up answers its Inbox item.
  "spending.topUp": ["spending", "questions"],
  "workspace.setCheckpoint": ["workspace.checkpoint", "spending"],
  // What the Inbox item's actions close or change, and the runs it names.
  "questions.letGoOn": ["questions", "runs"],
  "questions.stopJobLimit": ["questions", "runs"],
  // The Assistant's commands follow its agent.
  "agents.update": ["agents", "assistantCommands"],
  // It makes an agent, its chat, the platform skill and the trigger of its weekly review.
  "agents.ensureAssistant": ["agents", "assistantCommands", "skills", "triggers"],
  // An uninstall also changes the Jobs and the native installs of what it removed.
  "plugins.uninstall": [...PLUGIN_WORK, "jobs", "native-plugins"],
  "runners.workspacePlugin": ["native-plugins"],
  // Read again by `Dashboard` once the last queued layout is saved: a read between two saves would move a widget back.
  "widgets.saveLayout": [],
  // Read again by What waits once the write answers, without holding its confirmation on the reads (`WhatWaits.tsx`).
  "spending.stopJobs": [],
  "spending.dropItems": [],
};

/**
 * What to read again after a failure too: the mutation may have applied in part, or have found its list already out of
 * date. Only that list: a failed read of the namespace's access checks would replace the page, and the error with it.
 */
const staleOnFailure: Record<string, string[]> = {
  "runs.stop": ["runs.list"],
  "workspace.revokeInvitation": ["workspace.invitations"],
  // A write of a set that went out in part, or that found a budget already changed.
  "spending.setBudget": ["spending"],
  "spending.setJobLimit": ["spending"],
  "spending.setTimeZone": ["spending"],
  "workspace.setCheckpoint": ["workspace.checkpoint"],
  // An Inbox item another person already answered.
  "spending.topUp": ["questions", "spending"],
  "questions.acknowledge": ["questions"],
  "questions.mute": ["questions"],
  "questions.letGoOn": ["questions", "runs"],
  "questions.stopJobLimit": ["questions", "runs"],
};

/** The queries to read again after the mutation with this key; oRPC's keys are `[[namespace, procedure], { type: "mutation" }]`. */
export function staleQueries(key: MutationKey | undefined): string[] {
  const path = key?.[0];
  if (!Array.isArray(path) || path.length < 2) return [];
  return makesStale[path.join(".")] ?? [String(path[0])];
}

/** A failed query is asked again up to three times, TanStack's default, unless the server refused it: a 4xx answers the same again. */
const retry = (failures: number, error: DefaultError) => failures < 3 && !(error instanceof ORPCError && error.status >= 400 && error.status < 500);

/** Reads again the queries under each of `paths` (`"tables"`, or `"skills.list"`). */
export const invalidatePaths = (client: QueryClient, paths: string[]) =>
  Promise.all(paths.map((path) => client.invalidateQueries({ queryKey: [path.split(".")] })));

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
      onError: (_error, _variables, _context, mutation) => {
        const [path] = mutation.options.mutationKey ?? [];
        if (Array.isArray(path)) void invalidatePaths(client, staleOnFailure[path.join(".")] ?? []);
      },
    }),
  });
  return client;
}
