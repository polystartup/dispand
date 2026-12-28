import { call, ORPCError } from "@orpc/server";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { Tx } from "../db/client.ts";
import { user, workspaceInvitations } from "../db/schema.ts";
import { message } from "../messages/index.ts";
import { canRead, manages } from "../workspace/authorize.ts";
import type { ActPage, PageAct } from "./acts.ts";
import type { Powers } from "./powers.ts";
import type { PageRead } from "./reads.ts";

// What a page with manager rights does of inviting people (`invitePeople`): only the addresses its approved version names, each
// with the role it gives, through the app's own invitations and their checks, as the manager who has the page open, on their
// click. Only a new invitation goes out: one still waiting is never sent again. The page never gets an invitation's link.

type Invited = NonNullable<Powers["invitePeople"]>["people"];

// `canRead`'s own subquery joins `user`: the person asked about is told apart from it.
const person = alias(user, "person");

/** An invitation still waiting, as People lists them. */
const live = () => gt(workspaceInvitations.expiresAt, sql`clock_timestamp()`);

/** The address as the approved version names it, with its role; any other is refused. */
function declaredOf(given: unknown, email: string): Invited[number] {
  const found = (given as { people: Invited }).people.find((p) => p.email === email.trim().toLowerCase());
  if (!found) throw new ORPCError("FORBIDDEN", message("pages.notAllowed"));
  return found;
}

/** Each address the page may invite, with its role, and whether it waits on an invitation or is in the workspace already. */
const invitationsStatus: PageRead = {
  name: "invitations_status",
  input: z.object({}),
  output: z.array(z.object({ email: z.string(), role: z.string(), status: z.enum(["invited", "member", "none"]) })),
  read: async (context) => {
    const { workspaceId } = context.access;
    const people = (context.given as { people: Invited }).people;
    const emails = people.map((p) => p.email);
    const [waiting, members] = await Promise.all([
      context.db
        .select({ email: workspaceInvitations.email })
        .from(workspaceInvitations)
        .where(and(eq(workspaceInvitations.workspaceId, workspaceId), inArray(workspaceInvitations.email, emails), live())),
      context.db
        .select({ email: person.email })
        .from(person)
        .where(and(inArray(sql`lower(${person.email})`, emails), canRead(context.db, person.id, workspaceId))),
    ]);
    const has = (rows: { email: string }[], email: string) => rows.some((r) => r.email.toLowerCase() === email);
    return people.map((p) => ({ ...p, status: has(members, p.email) ? "member" : has(waiting, p.email) ? "invited" : "none" }));
  },
};

/** The page's Audit row as the last statement of the procedure's transaction, while its opener manages the workspace. */
const asOpener = (context: Parameters<PageAct["act"]>[0], page: Pick<ActPage, "hold" | "ok">) => async (tx: Tx) => {
  await page.hold(tx);
  // Read with the write's locks held: whoever has the page open still manages the workspace.
  if (!(await manages(tx, context.access.workspaceId, context.actorId))) throw new ORPCError("FORBIDDEN", message("pages.managersOnly"));
  await page.ok(tx, null);
};

/** Invites one of the addresses the approved version names, with its role: refused while an invitation to it waits. */
const peopleInvite: PageAct = {
  name: "people_invite",
  input: z.object({ email: z.string().max(254) }),
  act: async (context, input: { email: string }, page) => {
    const { email, role } = declaredOf(context.given, input.email);
    const { organizationId, workspaceId } = context.access;
    const { router } = await import("../rpc/router.ts");
    const made = await call(
      router.workspace.invite,
      { organizationId, workspaceId, email, role },
      { context: { ...context, pageAct: asOpener(context, page) } as never, path: ["workspace", "invite"] },
    );
    // shortcut: told committed once the procedure returns, as an agent's change is (`agent-acts.ts`).
    page.committed();
    // Never its link: whoever reads the page's answers can't pass it on. Not sent, the manager invites them again from People, which shows a new link.
    return { emailed: made.emailed };
  },
};

/** Revokes the invitation waiting for one of the addresses the approved version names. */
const invitationsRevoke: PageAct = {
  name: "invitations_revoke",
  input: z.object({ email: z.string().max(254) }),
  act: async (context, input: { email: string }, page) => {
    const { email } = declaredOf(context.given, input.email);
    const { organizationId, workspaceId } = context.access;
    const [waiting] = await context.db
      .select({ id: workspaceInvitations.id })
      .from(workspaceInvitations)
      .where(and(eq(workspaceInvitations.workspaceId, workspaceId), eq(workspaceInvitations.email, email), live()));
    if (!waiting) throw new ORPCError("NOT_FOUND", message("pages.notInvited"));
    const { router } = await import("../rpc/router.ts");
    await call(
      router.workspace.revokeInvitation,
      { organizationId, workspaceId, id: waiting.id },
      { context: { ...context, pageAct: asOpener(context, page) } as never, path: ["workspace", "revokeInvitation"] },
    );
    page.committed();
    return { ok: true };
  },
};

export const INVITE_READS: PageRead[] = [invitationsStatus];
export const INVITE_ACTS: PageAct[] = [peopleInvite, invitationsRevoke];
