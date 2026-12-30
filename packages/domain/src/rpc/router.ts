import { assistantCommands } from "../assistant/commands.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ORPCError } from "@orpc/server";
import { getIP } from "better-auth/api";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import { account, session, twoFactor, user } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { DisplayName, PersonName } from "../text.ts";
import { Email } from "../workspace/invitations.ts";
import { bootstrapOrganization } from "../workspace/lifecycle.ts";
import { type Auth, withIdentity } from "../auth.ts";
import { inScope, refusalOf, SYSTEM } from "../db/scope.ts";
import { agents } from "../agents/procedures.ts";
import { artifacts } from "../artifacts/procedures.ts";
import { access } from "../access/procedures.ts";
import { audit } from "../audit/procedures.ts";
import { files } from "../data/files.ts";
import { rows } from "../data/rows.ts";
import { starters } from "../assistant/starters/procedures.ts";
import { fields, tables } from "../data/tables.ts";
import { onboarding } from "../onboarding.ts";
import { caseRuns } from "../jobs/case-runs.ts";
import { cases } from "../jobs/cases.ts";
import { jobs } from "../jobs/procedures.ts";
import { memoriesRouter as memories } from "../memory/procedures.ts";
import { harnesses } from "../harnesses/procedures.ts";
import { workspace } from "../workspace/procedures.ts";
import { organization } from "../workspace/organization.ts";
import { profile } from "../workspace/profile.ts";
import { system } from "../workspace/system.ts";
import { pages, widgets } from "../pages/procedures.ts";
import { push } from "../push/procedures.ts";
import { notifications } from "../notifications/settings.ts";
import { notesProcedures } from "../notes/notes.ts";
import { connectedApps } from "../connector/apps.ts";
import { accessTokenProcedures as accessTokens } from "../tokens/procedures.ts";
import { questions } from "../questions/procedures.ts";
import { help } from "../help/procedures.ts";
import { searchResources } from "../search/resources.ts";
import { runners } from "../runners/procedures.ts";
import { marketplaces } from "../plugins/marketplace-procedures.ts";
import { plugins } from "../plugins/procedures.ts";
import { draft } from "../plugins/drafts.ts";
import { fromTemplate, templatePreview, templates } from "../plugins/from-template.ts";
import { exportSetup } from "../plugins/setup-export.ts";
import { tools } from "../tools/procedures.ts";
import { triggers } from "../triggers/procedures.ts";
import { listCount, takeAgain } from "../triggers/take-again.ts";
import { workList } from "../triggers/work-list.ts";
import { skills } from "../skills/procedures.ts";
import { spending } from "../spending/procedures.ts";
import { runs, workflows } from "../workflows/procedures.ts";
import { base, type InitialContext, signedInProcedure } from "./context.ts";
import { PROVIDER_IDS, type ProviderId } from "../audit/model.ts";
import { recordAudit } from "../audit/record.ts";
import { mine } from "../workspace/authorize.ts";
import { shareHolds } from "../workspace/hold.ts";
import { message } from "../messages/index.ts";

/** Constant-time comparison (digests have equal length whatever the inputs). */
function sameSecret(given: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

/**
 * Wrong setup codes, counted per install (its Better Auth) in one window that starts at the first:
 * per client address, and in all, so changing address doesn't escape the limit. In memory, like
 * Better Auth's default sign-in throttle: a restart clears them.
 */
const SETUP_WINDOW_MS = 15 * 60_000;
const SETUP_FAILURES_PER_ADDRESS = 5;
const SETUP_FAILURES_IN_ALL = 20;
type SetupFailures = { since: number; total: number; byAddress: Map<string, number> };
const setupFailures = new WeakMap<Auth, SetupFailures>();

/**
 * Refuses unless this server makes its own accounts and `setupCode` is its setup code. Wrong codes are counted
 * per install for first-run setup and password reset together, so the two give one budget of guesses.
 */
function checkSetupCode(context: InitialContext, setupCode: string) {
  if (context.setup === false) throw new ORPCError("FORBIDDEN", message("auth.setupRefused"));
  // The sign-in throttle's client address (X-Real-IP, through Better Auth's options); none is one address of its own.
  const address = getIP(context.headers, context.auth.options) ?? "";
  const now = (context.now?.() ?? new Date()).getTime();
  const counted = setupFailures.get(context.auth);
  const failures = counted && now - counted.since < SETUP_WINDOW_MS ? counted : undefined;
  // Refused even with the right code. Checked and counted before any await, so parallel requests can't overshoot.
  if (failures && (failures.total >= SETUP_FAILURES_IN_ALL || (failures.byAddress.get(address) ?? 0) >= SETUP_FAILURES_PER_ADDRESS)) {
    throw new ORPCError("TOO_MANY_REQUESTS", message("auth.setupThrottled"));
  }
  // Same error as "owner exists", so a wrong code reveals nothing. Checked before any work.
  if (!sameSecret(setupCode, context.setupCode)) {
    const next = failures ?? { since: now, total: 0, byAddress: new Map<string, number>() };
    next.total++;
    next.byAddress.set(address, (next.byAddress.get(address) ?? 0) + 1);
    setupFailures.set(context.auth, next);
    throw new ORPCError("FORBIDDEN", message("auth.setupRefused"));
  }
}

const setup = base
  .input(
    z.object({
      name: PersonName,
      email: Email,
      organizationName: DisplayName.optional(),
      workspaceName: DisplayName.optional(),
      setupCode: z.string().max(256),
      password: z.string().min(8).max(128), // 128 is Better Auth's sign-in limit
    }),
  )
  .handler(async ({ input, context }) => {
    checkSetupCode(context, input.setupCode);
    // Cheap refusal first: a finished install must not spend a password hash per request.
    const [existing] = await inScope(SYSTEM, () => context.db.select({ n: count() }).from(user));
    if (existing && existing.n > 0) throw new ORPCError("FORBIDDEN", message("auth.setupRefused"));
    // First run creates the owner and their workspace atomically: only with Better Auth's tables on `db`.
    if (context.authDb !== context.db) throw new ORPCError("FORBIDDEN", message("auth.setupRefused"));
    const ownerId = newId("user");
    const ctx = await context.auth.$context;
    const password = await ctx.password.hash(input.password);
    await withIdentity(
      context,
      async (tx) => {
        // Serializes concurrent first-run requests: the second one sees the owner and is refused.
        // (Checked again here: another request may have finished since the cheap check.)
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('dispand:setup'))`);
        const [row] = await tx.select({ n: count() }).from(user);
        if (row && row.n > 0) throw new ORPCError("FORBIDDEN", message("auth.setupRefused"));
        await tx.insert(user).values({ id: ownerId, name: input.name, email: input.email });
        await tx.insert(account).values({
          id: newId("acct"),
          accountId: ownerId,
          providerId: "credential",
          userId: ownerId,
          password,
        });
      },
      async (tx) => {
        const workspaceId = newId("ws");
        await bootstrapOrganization(tx, {
          userId: ownerId,
          organizationId: newId("org"),
          workspaceId,
          name: input.organizationName,
          workspaceName: input.workspaceName,
        });
      },
    );
    return { ownerId };
  });

/**
 * Sets a new password for an account with the server's setup code, for whoever runs the server (who already holds
 * its database), ends that account's sessions, turns its two-factor off and unlinks its identity providers. The answer is the same whether or not an account uses the address.
 */
const resetPassword = base
  .input(z.object({ email: z.email(), setupCode: z.string().max(256), password: z.string().min(8).max(128) }))
  .handler(async ({ input, context }) => {
    checkSetupCode(context, input.setupCode);
    // Only where the password, the sessions and the Audit rows can commit together, as for first-run setup.
    if (context.authDb !== context.db) throw new ORPCError("FORBIDDEN", message("auth.setupRefused"));
    // Hashed whether or not the account exists, so the time taken doesn't say either.
    const password = await (await context.auth.$context).password.hash(input.password);
    // Better Auth's own lookup, outside any scope: the address is the person's, not something a scope may read.
    const found = await (await context.auth.$context).internalAdapter.findUserByEmail(input.email.toLowerCase());
    if (!found) return { done: true };
    const userId = found.user.id;
    // On one database (the only place a reset is offered) the password, two-factor, the unlinked providers, the ended sessions and the Audit rows commit together.
    // Each workspace the person can open gets its row, none in an organization the install refuses (as `workspace/profile.ts`).
    let unlinked: { providerId: string }[] = [];
    await withIdentity(
      context,
      async (tx) => {
        await tx
          .update(account)
          .set({ password, updatedAt: new Date() })
          .where(and(eq(account.userId, userId), eq(account.providerId, "credential")));
        // A direct delete skips Better Auth's hook that writes the unlink's Audit row: written below.
        unlinked = await tx
          .delete(account)
          .where(and(eq(account.userId, userId), inArray(account.providerId, [...PROVIDER_IDS])))
          .returning({ providerId: account.providerId });
        await tx.delete(twoFactor).where(eq(twoFactor.userId, userId));
        await tx.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, userId));
        await tx.delete(session).where(eq(session.userId, userId));
      },
      async (tx) => {
        const opens = await mine(tx, userId);
        await shareHolds(
          tx,
          opens.map((w) => w.workspaceId),
        );
        for (const { organizationId, workspaceId } of opens) {
          if (refusalOf(context.db, organizationId)) continue;
          const row = { workspaceId, ownerId: userId, actor: { type: "user", userId }, resource: { type: "user", id: userId } } as const;
          await recordAudit(tx, { ...row, action: "profile.passwordReset" });
          for (const { providerId } of unlinked)
            await recordAudit(tx, { ...row, action: "profile.providerUnlinked", details: { provider: providerId as ProviderId } });
        }
      },
    );
    return { done: true };
  });

// `enrollsAccounts`: whether this server makes accounts itself (first setup, invitations), which an
// embedding server started with `setup: false` does its own way.
const status = base.handler(async ({ context }) => {
  const providers = context.providers ?? [];
  if (context.setup === false) return { needsSetup: false, enrollsAccounts: false, providers };
  const [row] = await inScope(SYSTEM, () => context.db.select({ n: count() }).from(user));
  return { needsSetup: !row || row.n === 0, enrollsAccounts: true, providers };
});

const me = signedInProcedure.handler(async ({ context }) => ({ ownerId: context.ownerId }));

// Written out so the package's declarations name each part instead of inlining the whole tree,
// which grows past what the compiler will serialize (TS7056).
export const router: {
  assistantCommands: typeof assistantCommands;
  starters: typeof starters;
  search: { resources: typeof searchResources };
  help: typeof help;
  auth: { setup: typeof setup; resetPassword: typeof resetPassword; status: typeof status; me: typeof me };
  runners: typeof runners;
  harnesses: typeof harnesses;
  agents: typeof agents & {
    draft: typeof draft;
    createFromTemplate: typeof fromTemplate;
    templates: typeof templates;
    templatePreview: typeof templatePreview;
  };
  triggers: typeof triggers & { workList: typeof workList; takeAgain: typeof takeAgain; listCount: typeof listCount };
  jobs: typeof jobs;
  cases: typeof cases & typeof caseRuns;
  skills: typeof skills;
  marketplaces: typeof marketplaces;
  plugins: typeof plugins & { exportSetup: typeof exportSetup };
  workflows: typeof workflows;
  runs: typeof runs;
  questions: typeof questions;
  push: typeof push;
  notifications: typeof notifications;
  notes: typeof notesProcedures;
  connectedApps: typeof connectedApps;
  accessTokens: typeof accessTokens;
  pages: typeof pages;
  widgets: typeof widgets;
  onboarding: typeof onboarding;
  tables: typeof tables;
  fields: typeof fields;
  rows: typeof rows;
  files: typeof files;
  tools: typeof tools;
  workspace: typeof workspace;
  organization: typeof organization;
  profile: typeof profile;
  system: typeof system;
  audit: typeof audit;
  memories: typeof memories;
  artifacts: typeof artifacts;
  spending: typeof spending;
  access: typeof access;
} = {
  assistantCommands,
  starters,
  search: { resources: searchResources },
  help,
  auth: { setup, resetPassword, status, me },
  runners,
  harnesses,
  // `draft`: a Job's drafted agent, kept in its setup's plugin (`plugins/drafts.ts`); `createFromTemplate`: one made from a plugin's
  // template, which `templates` lists and `templatePreview` reads before.
  agents: { ...agents, draft, createFromTemplate: fromTemplate, templates, templatePreview },
  // `workList`: a Take next trigger's list (`triggers/work-list.ts`); `takeAgain`, `listCount`: its rows (`triggers/take-again.ts`).
  triggers: { ...triggers, workList, takeAgain, listCount },
  jobs,
  cases: { ...cases, ...caseRuns },
  skills,
  marketplaces,
  plugins: { ...plugins, exportSetup },
  workflows,
  runs,
  questions,
  push,
  notifications,
  notes: notesProcedures,
  connectedApps,
  accessTokens,
  pages,
  widgets,
  onboarding,
  tables,
  fields,
  rows,
  files,
  tools,
  workspace,
  organization,
  profile,
  system,
  audit,
  memories,
  artifacts,
  spending,
  access,
};

export type Router = typeof router;
