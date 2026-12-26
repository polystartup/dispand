import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";
import { parse, owner, unwrap, where } from "../test-support-source.ts";
import { manager, member, notJob, orgOwner, signedIn } from "./context.ts";
import { router } from "./router.ts";

const src = join(import.meta.dirname, "..");
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [join(dir, e.name)] : [],
  );

/** Every procedure of the router, by its path, with the middlewares it runs. */
function procedures(at: Record<string, unknown>, path: string[] = []): { path: string; middlewares: unknown[] }[] {
  return Object.entries(at).flatMap(([key, value]) => {
    const def = (value as { "~orpc"?: { middlewares: unknown[] } })["~orpc"];
    if (def) return [{ path: [...path, key].join("."), middlewares: def.middlewares }];
    return value && typeof value === "object" ? procedures(value as Record<string, unknown>, [...path, key]) : [];
  });
}

/**
 * Every `inScope` call whose scope names an organization and no workspace (spreads aside, which
 * carry a workspace), as `file:enclosing declaration`.
 */
function organizationScopes(): string[] {
  const found: string[] = [];
  for (const path of sources(src)) {
    const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      const scope = ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "inScope" ? node.arguments[0] : undefined;
      if (scope && ts.isObjectLiteralExpression(scope)) {
        const names = scope.properties.map((p) => (ts.isSpreadAssignment(p) ? "..." : p.name && ts.isIdentifier(p.name) ? p.name.text : "?"));
        if (names.includes("organizationId") && !names.includes("workspaceId") && !names.includes("...")) {
          let at: ts.Node | undefined = node.parent;
          while (at && !ts.isVariableDeclaration(at) && !ts.isFunctionDeclaration(at)) at = at.parent;
          const name = at && (ts.isVariableDeclaration(at) || ts.isFunctionDeclaration(at)) && at.name && ts.isIdentifier(at.name) ? at.name.text : "?";
          found.push(`${relative(src, path)}:${name}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return found;
}

test("only orgOwner procedures, workspace.contacts and accepting an invitation to several workspaces open an organization scope", () => {
  // The organization scope (no workspace) is opened in `orgOwner`, after `authorizeOrganization`, and in `workspace.contacts`,
  // for the organizations the caller's own membership rows (read under the person alone) name: it reads their owners, nothing else.
  // `inPlace` opens it for the recipient of an invitation to several workspaces (their token's rows, read under SYSTEM, name it),
  // so all its assignments commit together: it claims the token's rows, checks its inviter and writes the memberships and Audit.
  expect(organizationScopes()).toEqual(["rpc/context.ts:orgOwner", "workspace/invitations.ts:inPlace", "workspace/people.ts:contacts"]);
  const all = procedures(router);
  expect(all.length).toBeGreaterThan(100);
  // Every organization procedure goes through `orgOwner`.
  const organization = all.filter((p) => p.path.startsWith("organization."));
  expect(organization.map((p) => p.path)).toEqual([
    "organization.directory",
    "organization.workspaceDeletion",
    "organization.deleteWorkspace",
    "organization.readyWorkspace",
    "organization.workLeft",
    "organization.stopAtWork",
    "organization.cancelReadying",
    "organization.markRunnerGone",
    "organization.holdWorkspace",
    "organization.releaseWorkspace",
    "organization.exportPlan",
    "organization.confirmation",
    "organization.confirm",
    "organization.importStatus",
    "organization.importPart",
    "organization.importDiscard",
    "organization.importReview",
    "organization.importRun",
    "organization.rename",
    "organization.assign",
    "organization.unassign",
    "organization.invite",
    "organization.removeMember",
    "organization.archiveMember",
    "organization.archived",
    "organization.restoreMember",
    "organization.transferOwnership",
    "organization.retention",
    "organization.setRetention",
  ]);
  expect(organization.filter((p) => !p.middlewares.includes(orgOwner))).toEqual([]);
});

test("every procedure admits its caller through a gate, but the few meant to be public", () => {
  const gates: unknown[] = [signedIn, member, manager, orgOwner];
  const open = procedures(router)
    .filter((p) => !p.middlewares.some((m) => gates.includes(m)))
    .map((p) => p.path);
  // First-run setup and its status, and a new account's sign-up through an invitation, checked by its token.
  expect(open).toEqual(["auth.setup", "auth.resetPassword", "auth.status", "workspace.registerInvitation", "workspace.registrationPreview"]);
});

/**
 * Every `if` whose condition is a caller's Job alone (`context.job`, `context.jobPlace`) and whose
 * only statement throws: a Job refused as such, as `file#function`. A refusal that depends on the
 * input too (`context.job && input.skillId`) is not one.
 */
function jobRefusals(): string[] {
  const found: string[] = [];
  for (const path of sources(src)) {
    const visit = (node: ts.Node) => {
      if (ts.isIfStatement(node) && !node.elseStatement) {
        const condition = unwrap(node.expression);
        const then = ts.isBlock(node.thenStatement) && node.thenStatement.statements.length === 1 ? node.thenStatement.statements[0]! : node.thenStatement;
        if (ts.isPropertyAccessExpression(condition) && ["job", "jobPlace"].includes(condition.name.text) && ts.isThrowStatement(then)) {
          const at = owner(node);
          if (!at) throw new Error(`a Job refusal outside any declaration: ${where(node)}`);
          found.push(`${relative(src, path)}#${at.path}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(path));
  }
  return found;
}

test("a procedure refuses a Job only through notJob, and these are the procedures that do", () => {
  // One refusal for every Job, whichever procedure it calls: no procedure or middleware of its own says it.
  expect(jobRefusals()).toEqual(["rpc/context.ts#notJob"]);
  const refusing = procedures(router)
    .filter((p) => p.middlewares.includes(notJob))
    .map((p) => p.path)
    .sort();
  // A person's own acts: a webhook URL they are shown once and its signature check, their workspaces, invitations, profile and what they hear about, the notes Jobs left them, subscriptions with their use and connected apps, what they send a chat, who reads it, the artifacts they let run, the chat they open on an agent, what a model rule matches for them, whether it was changed since they wrote to it, a conversation's setup card, their setups in their Inbox, and the owner's say over plugins and native CLI rules.
  expect(refusing).toEqual([
    "agents.chat",
    "agents.cliRules",
    "agents.previewRule",
    "agents.removeCliRule",
    "agents.setNativePlugins",
    "artifacts.consent",
    "artifacts.setConsent",
    "assistantCommands",
    "connectedApps.disconnect",
    "connectedApps.list",
    "files.hold",
    "help.page",
    "help.pages",
    "jobs.continuePastPlanLimit",
    "jobs.rerun",
    "jobs.try",
    "jobs.tryChanges",
    "memories.mine",
    "memories.move",
    "notes.list",
    "notes.markRead",
    "notifications.get",
    "notifications.update",
    "plugins.conflicts",
    "plugins.resolveConflict",
    "plugins.setAutoUpdate",
    "plugins.setReleaseNotes",
    "plugins.uninstall",
    "plugins.uninstallPreview",
    "profile.get",
    "profile.update",
    "questions.acknowledge",
    "questions.letGoOn",
    "questions.mute",
    "questions.setups",
    "questions.stopJobLimit",
    "questions.stuck",
    "rows.import",
    "rows.importNew",
    "runners.approvePairing",
    "runners.endSubscription",
    "runners.refusePairing",
    "runners.setPlanLimit",
    "runners.startEnrollment",
    "runs.acknowledge",
    "runs.conversations",
    "runs.editQueued",
    "runs.interruptChat",
    "runs.removeQueued",
    "runs.setChatSelection",
    "runs.share",
    "runs.steerQueued",
    "runs.unshare",
    "search.resources",
    "spending.dropItems",
    "spending.mine",
    "spending.setBudget",
    "spending.setJobLimit",
    "spending.setPlanLimit",
    "spending.setPrice",
    "spending.setTimeZone",
    "spending.stopJobs",
    "spending.topUp",
    "tools.postponeSetup",
    "tools.sendSetupStep",
    "tools.setupReadiness",
    "tools.tickSetupStep",
    "triggers.checkPoll",
    "triggers.replaceUrl",
    "triggers.setSignature",
    "workspace.acceptInvitation",
    "workspace.contacts",
    "workspace.invitation",
    "workspace.invitations",
    "workspace.invite",
    "workspace.managed",
    "workspace.mine",
    "workspace.people",
    "workspace.registerInvitation",
    "workspace.registrationPreview",
    "workspace.removePerson",
    "workspace.revokeInvitation",
    "workspace.setFilesLimit",
  ]);
});
