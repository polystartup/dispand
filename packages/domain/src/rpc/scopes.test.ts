import { readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import ts from "@typescript/typescript6";
import { expect, test } from "vitest";
import { gate as tokenGate } from "../api/gate.ts";
import { apiRouter } from "../api/router.ts";
import { eachParsed, owner, unwrap, where } from "../test-support-source.ts";
import { manager, member, notJob, orgOwner, reader, READER_PROCEDURES, signedIn } from "./context.ts";
import { router } from "./router.ts";

const src = join(import.meta.dirname, "..");
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [join(dir, e.name)] : [],
  );
// Every source file, parsed once for the scans below and yielding between files, so the worker's timers keep running.
const files = await eachParsed(sources(src), (source, path) => [{ path, source }]);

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
  for (const { path, source } of files) {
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
    visit(source);
  }
  return found;
}

test("only orgOwner procedures, workspace.contacts, workspace.setFilesLimit and accepting an invitation to several workspaces open an organization scope", () => {
  // The organization scope (no workspace) is opened in `orgOwner`, after `authorizeOrganization`, and in `workspace.contacts`,
  // for the organizations the caller's own membership rows (read under the person alone) name: it reads their owners, nothing else.
  // `inPlace` opens it for the recipient of an invitation to several workspaces (their token's rows, read under SYSTEM, name it),
  // so all its assignments commit together: it claims the token's rows, checks its inviter and writes the memberships and Audit.
  // `setFilesLimit` opens it once its caller, never a Job, is found to be the organization's owner: the limit is the organization's,
  // and its Audit row goes to each of its workspaces.
  expect(organizationScopes()).toEqual([
    "rpc/context.ts:orgOwner",
    "workspace/invitations.ts:inPlace",
    "workspace/people.ts:contacts",
    "workspace/procedures.ts:setFilesLimit",
  ]);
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
    "organization.ownedBy",
    "organization.archiveMember",
    "organization.disableTwoFactor",
    "organization.archived",
    "organization.restoreMember",
    "organization.transferOwnership",
    "organization.retention",
    "organization.setRetention",
  ]);
  expect(organization.filter((p) => !p.middlewares.includes(orgOwner))).toEqual([]);
});

test("every procedure admits its caller through a gate, but the few meant to be public", () => {
  const gates: unknown[] = [signedIn, reader, member, manager, orgOwner];
  const open = procedures(router)
    .filter((p) => !p.middlewares.some((m) => gates.includes(m)))
    .map((p) => p.path);
  // First-run setup and its status, and a new account's sign-up through an invitation, checked by its token: with a provider too, whose way back is read from the browser's own cookie.
  expect(open).toEqual([
    "auth.setup",
    "auth.resetPassword",
    "auth.status",
    "workspace.registerInvitation",
    "workspace.registrationPreview",
    "workspace.invitationProvider",
    "workspace.invitationReturn",
  ]);
});

test("every call of the read API admits a token through its one gate, for the group listed here, and no procedure of the app does", () => {
  // A new call fails until it is listed: check that it only reads, what a person of that group reads in the app, and never a conversation.
  const GROUPS = {
    "jobs.get": "jobs",
    "jobs.delivery": "jobs",
    "tables.list": "rows",
    "tables.rows": "rows",
    "audit.list": "audit",
    "audit.daily": "audit",
    usage: "usage",
  };
  const calls = procedures(apiRouter);
  const metaOf = (path: string) =>
    path.split(".").reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], apiRouter) as {
      "~orpc": { meta: { group?: string }; route: { method?: string }; inputSchema?: unknown; outputSchema?: unknown };
    };
  expect(Object.fromEntries(calls.map((c) => [c.path, metaOf(c.path)["~orpc"].meta.group]))).toEqual(GROUPS);
  expect(calls.filter((c) => !c.middlewares.includes(tokenGate))).toEqual([]);
  expect(calls.filter((c) => metaOf(c.path)["~orpc"].route.method !== "GET" || !metaOf(c.path)["~orpc"].outputSchema)).toEqual([]);
  // Neither side's gate is on the other's router.
  const gates: unknown[] = [signedIn, reader, member, manager, orgOwner];
  expect(calls.filter((c) => c.middlewares.some((m) => gates.includes(m)))).toEqual([]);
  expect(procedures(router).filter((p) => p.middlewares.includes(tokenGate))).toEqual([]);
});

/**
 * Every `if` whose condition is a caller's Job alone (`context.job`, `context.jobPlace`) and whose
 * only statement throws: a Job refused as such, as `file#function`. A refusal that depends on the
 * input too (`context.job && input.skillId`) is not one.
 */
function jobRefusals(): string[] {
  const found: string[] = [];
  for (const { path, source } of files) {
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
    visit(source);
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
  // A person's own acts: which private agents, triggers and skills other people have, who may open an agent of theirs, a webhook URL they are shown once and its signature check, dropping what waits on a trigger on hold, their workspaces, invitations, profile and what they hear about, the notes Jobs left them, subscriptions with their use, connected apps and access tokens, what they send a chat, who reads it, the artifacts they let run, the chat they open on an agent, what a model rule matches for them, the inputs they keep as cases and run again, whether it was changed since they wrote to it, a conversation's setup card, their setups in their Inbox, whom they pass an item of it to or take one over from, the pages they take no requests from, a download of the Audit, pairing, renaming, updating or unpairing a runner and adding, changing, testing or removing a harness or model key, the owner's say over plugins and native CLI rules, whether an agent may push to a default branch, and who has access to an item.
  expect(refusing).toEqual([
    "access.directory",
    "access.get",
    "access.preview",
    "access.set",
    "accessTokens.create",
    "accessTokens.list",
    "accessTokens.revoke",
    "agents.chat",
    "agents.cliRules",
    "agents.closed",
    "agents.opening",
    "agents.previewRule",
    "agents.privateCopy",
    "agents.removeCliRule",
    "agents.setCanWait",
    "agents.setConsultSteering",
    "agents.setNativePlugins",
    "agents.setPushDefaultBranch",
    "agents.setToolLimits",
    "artifacts.consent",
    "artifacts.setConsent",
    "assistantCommands",
    "audit.download",
    "cases.delete",
    "cases.forJob",
    "cases.keep",
    "cases.list",
    "cases.results",
    "cases.run",
    "connectedApps.disconnect",
    "connectedApps.list",
    "files.hold",
    "harnesses.create",
    "harnesses.delete",
    "harnesses.detect",
    "harnesses.update",
    "help.page",
    "help.pages",
    "jobs.continueOnSubscription",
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
    "organization.disableTwoFactor",
    "pages.closed",
    "plugins.conflicts",
    "plugins.resolveConflict",
    "plugins.setAutoUpdate",
    "plugins.setReleaseNotes",
    "plugins.uninstall",
    "plugins.uninstallPreview",
    "profile.get",
    "profile.linkProvider",
    "profile.update",
    "questions.acknowledge",
    "questions.answerTogether",
    "questions.away",
    "questions.letGoOn",
    "questions.mute",
    "questions.pass",
    "questions.receivers",
    "questions.resumePageRequests",
    "questions.setups",
    "questions.stopJobLimit",
    "questions.stopPageRequests",
    "questions.stuck",
    "questions.summary",
    "questions.takeOver",
    "rows.import",
    "rows.importNew",
    "runners.approvePairing",
    "runners.endSubscription",
    "runners.installUpdate",
    "runners.pairing",
    "runners.refreshClis",
    "runners.refusePairing",
    "runners.revoke",
    "runners.setPlanLimit",
    "runners.setup",
    "runners.startEnrollment",
    "runners.stopWaiting",
    "runners.update",
    "runs.acknowledge",
    "runs.addContext",
    "runs.browser",
    "runs.changeDeadline",
    "runs.closed",
    "runs.conversations",
    "runs.editQueued",
    "runs.goOn",
    "runs.interruptChat",
    "runs.removeQueued",
    "runs.setChatSelection",
    "runs.share",
    "runs.steerQueued",
    "runs.unshare",
    "search.resources",
    "skills.closed",
    "spending.dropItems",
    "spending.mine",
    "spending.setBudget",
    "spending.setJobLimit",
    "spending.setPlanLimit",
    "spending.setPrice",
    "spending.setTimeZone",
    "spending.stopJobs",
    "spending.topUp",
    "tools.allowedAgents",
    "tools.postponeSetup",
    "tools.removeAllowedAgent",
    "tools.sendSetupStep",
    "tools.setupReadiness",
    "tools.tickSetupStep",
    "triggers.allowAccount",
    "triggers.checkPoll",
    "triggers.closed",
    "triggers.dropWaiting",
    "triggers.replaceUrl",
    "triggers.setSignature",
    "triggers.takeAgain",
    "workflows.closed",
    "workflows.stopClosed",
    "workspace.acceptInvitation",
    "workspace.builtinTeams",
    "workspace.contacts",
    "workspace.holdAutomations",
    "workspace.invitation",
    "workspace.invitationEmail",
    "workspace.invitationProvider",
    "workspace.invitationReturn",
    "workspace.invitations",
    "workspace.invite",
    "workspace.managed",
    "workspace.mine",
    "workspace.ownedBy",
    "workspace.people",
    "workspace.registerInvitation",
    "workspace.registrationPreview",
    "workspace.releaseAutomations",
    "workspace.removePerson",
    "workspace.revokeInvitation",
    "workspace.setFilesLimit",
    "workspace.setRole",
    "workspace.setTeamPermission",
    "workspace.teamCandidates",
    "workspace.updateAdmins",
  ]);
});

test("the procedures a reader may call are those of READER_PROCEDURES, no more and no fewer", () => {
  // One on the gate and not listed admits readers unnoticed: check what it returns, then list it. One listed and not on it refuses them.
  const admitting = procedures(router)
    .filter((p) => p.middlewares.includes(reader))
    .map((p) => p.path);
  expect(admitting.sort()).toEqual([...READER_PROCEDURES].sort());
});

/** What gives a reader, by its module: the variant of `authorize`, the listings of the workspaces a person can open with the query behind them, and the people directory. */
const READER_VARIANTS: Record<string, string[]> = {
  "workspace/authorize.ts": ["authorizeReading", "canRead", "mine", "listMine", "openable"],
  "workspace/people.ts": ["workspacePeopleRows"],
};

/**
 * Every use of a reader variant (under whatever name it is imported, its own module's included) or of the
 * `workspace_members` table (as the schema's, or named in SQL), as `file#declaration name`, each once.
 */
function readerReads(): string[] {
  const found = new Set<string>();
  for (const { path, source } of files) {
    const file = relative(src, path);
    if (file === "db/schema.ts") continue;
    const add = (node: ts.Node, name: string) => found.add(`${file}#${owner(node)?.path ?? "?"} ${name}`);
    const names = new Map<string, string>(["workspaceMembers", ...(READER_VARIANTS[file] ?? [])].map((name) => [name, name]));
    /** The module `specifier` names, when it holds reader variants. */
    const holder = (specifier: ts.Node | undefined) => {
      const module = specifier && ts.isStringLiteralLike(specifier) ? relative(src, join(dirname(path), specifier.text)) : "";
      return module in READER_VARIANTS ? module : undefined;
    };
    /** `imported` is named `local` in this file. */
    const bind = (module: string | undefined, imported: string, local: string) => {
      if (imported === "workspaceMembers" || (module && READER_VARIANTS[module]!.includes(imported))) names.set(local, imported);
    };
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const module = holder(node.moduleSpecifier);
        const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
        // A namespace import or a re-export would hide a variant's uses from this scan.
        if (module && (ts.isExportDeclaration(node) || (bindings && ts.isNamespaceImport(bindings)))) add(node, module);
        if (bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings)))
          for (const { name, propertyName } of bindings.elements) bind(module, (propertyName ?? name).text, name.text);
        return;
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const module = holder(node.arguments[0]);
        const declared = ts.isAwaitExpression(node.parent) && ts.isVariableDeclaration(node.parent.parent) ? node.parent.parent.name : undefined;
        const elements = declared && ts.isObjectBindingPattern(declared) ? declared.elements : undefined;
        // Kept whole, or its rest: as a namespace import.
        if (module && (!elements || elements.some((e) => e.dotDotDotToken))) add(node, module);
        for (const { name, propertyName } of elements ?? [])
          if (ts.isIdentifier(name)) bind(module, propertyName && ts.isIdentifier(propertyName) ? propertyName.text : name.text, name.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    // Once every name is known: a dynamic import may come after a use.
    const uses = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
      // A variant's own name where it is declared is no use of it.
      if (ts.isIdentifier(node) && ts.isFunctionDeclaration(node.parent) && node.parent.name === node) return;
      if (ts.isIdentifier(node) && names.has(node.text) && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)) {
        // `x.mine` is another's; `schema.workspaceMembers` is the table.
        const property = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
        if (!property || node.text === "workspaceMembers") add(node, names.get(node.text)!);
      }
      if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) && node.text.includes("workspace_members"))
        add(node, "workspace_members");
      ts.forEachChild(node, uses);
    };
    uses(source);
  }
  return [...found].sort();
}

test("every use of a reader variant and every direct read of workspace_members is one of these", () => {
  // Any other code asks `authorize`, `hasRole`, `isManager` or `accessibleWorkspaces`, for which a reader has no role.
  // A new line here: say what a reader gets from it, and class it.
  expect(readerReads()).toEqual([
    // The shared item check: a reader is capped at View on what they may open, and a list gives only who can open the workspace.
    "access/check.ts#accessible canRead",
    // A Custom item's list (`custom`): read only while the person can open the workspace, a reader capped at View by `accessible`;
    // the built-in teams a list may name, Managers and Members, are read from the role.
    "access/check.ts#custom workspaceMembers",
    // Who has access to an item: everyone who can open the workspace, a reader capped at View by the check; and the people a list may name.
    "access/items.ts#holders workspaceMembers",
    // A list names only people who can open the workspace; a reader is named at View only.
    "access/procedures.ts#checkSubjects canRead",
    "access/procedures.ts#directory canRead",
    "access/procedures.ts#directory workspacePeopleRows",
    // A refusal: the role of each person it would let in, to count, never name, whom Managers or Members let in; returns no role.
    "access/procedures.ts#listable workspaceMembers",
    // Who an agent may ask: a reader's row is left out.
    "agents/escalations.ts#memberOf workspaceMembers",
    // The managers a member is told to ask.
    "connector/connect.ts#openable workspaceMembers",
    // Admit a reader, to a table's file and its rows as they change.
    "data/files.ts#openAttachment authorizeReading",
    "data/rows.ts#stream authorizeReading",
    // Fixtures.
    "db/upgrade-fixture.ts#SEEDED_TABLES[4] workspace_members",
    "db/upgrade-fixture.ts#seedPreUpgrade workspace_members",
    // An export, for the organization's owner alone: everyone in the workspace with their role, readers included, so a copy keeps them.
    "exports/scope.ts#present workspaceMembers",
    "exports/setup.ts#peopleKinds workspaceMembers",
    // Whose paused harness it is: its owner's name while they may open the workspace, Read-only too, shown to who oversees alone.
    "harnesses/procedures.ts#ownerName canRead",
    // Not a read: an import, for the organization's owner alone, writes the members its file names.
    "imports/people.ts#writeMembers workspaceMembers",
    // Not a read: what a new workspace holds, which a load deletes unasked (its owner's own membership kept).
    "imports/start.ts#NEW_HOLDS[4][0] workspaceMembers",
    "imports/start.ts#NEW_HOLDS[4][1] workspaceMembers",
    // Whom a morning summary may go to: `authorize` drops a reader before one is claimed or sent (`push/sender.ts`).
    "notifications/summary.ts#dueSummaries workspaceMembers",
    // A manager's page (`invitePeople`, managers only at each call): whether a named address is in the workspace, readers too.
    "pages/invite-acts.ts#invitationsStatus.read canRead",
    // A manager's page (`removePeople`, `changeTeams`, managers only at each call): readers too, with their role, by name.
    "pages/people-acts.ts#peopleNow canRead",
    "pages/people-acts.ts#peopleNow workspacePeopleRows",
    // Managers only.
    "platform/proposals.ts#itemsView canRead",
    // Whom an item may be passed to: each asked by `mayReceive`, which leaves a reader out.
    "questions/move.ts#receiversOf workspacePeopleRows",
    // The `reader` gate, and the type it shares with `member`.
    "rpc/context.ts#gate authorizeReading",
    "rpc/context.ts#reader authorizeReading",
    // An Audit row in each workspace the person opens, readers' included: it admits no one.
    "rpc/router.ts#resetPassword mine",
    // Whose paused runner it is: its owner's name while they may open the workspace, Read-only too, shown to who oversees alone.
    "runners/procedures.ts#list canRead",
    "runners/test-support.ts#personContext workspaceMembers",
    // People are found for a manager alone.
    "search/resources.ts#searchResources workspacePeopleRows",
    // Only locks the maker's row: `authorize` gives the role, none for a reader.
    "tokens/procedures.ts#create workspaceMembers",
    // Not a read: a ClickUp tool's name in the catalog.
    "tools/catalog.ts#CATALOG[14].actions[21] workspace_members",
    // Only locks the person's row as they save their own mailbox: who may was decided before, a member at least, never a reader.
    "tools/procedures.ts#saveOwnMailbox workspaceMembers",
    // A reader's row is left out.
    "tools/store.ts#ownViews workspacePeopleRows",
    "workspace/access.ts#accessibleWorkspaces workspaceMembers",
    // The role by name, for whoever asks for it: `asMember` takes it as an argument and defaults to `authorize`, which drops it.
    "workspace/authorize.ts#asMember authorizeReading",
    "workspace/authorize.ts#authorize authorizeReading",
    "workspace/authorize.ts#authorizeReading openable",
    // Whether the person has a role, or manages: a reader's row counts for neither.
    "workspace/authorize.ts#canRead workspaceMembers",
    "workspace/authorize.ts#hasOne workspaceMembers",
    "workspace/authorize.ts#hasRole workspaceMembers",
    "workspace/authorize.ts#inWorkspace workspaceMembers",
    "workspace/authorize.ts#isManager workspaceMembers",
    // Listings, readers' workspaces included but in `listAuthorized`; `resolveWorkspace` names one and admits no one.
    "workspace/authorize.ts#listAuthorized listMine",
    "workspace/authorize.ts#listMine mine",
    "workspace/authorize.ts#mine openable",
    "workspace/authorize.ts#mine workspaceMembers",
    "workspace/authorize.ts#openable workspaceMembers",
    "workspace/authorize.ts#resolveWorkspace mine",
    // Whom to ask for what only some may do (a proposal's approver, an account's use): a reader, who holds nothing, left out.
    "workspace/holders.ts#holdersIn workspaceMembers",
    "workspace/holders.ts#holdersIn workspacePeopleRows",
    // The role an invitation gives, and the one its recipient already holds.
    "workspace/invitations.ts#grant workspaceMembers",
    "workspace/invitations.ts#summary workspaceMembers",
    // The owner's directory and the roles they give; a transfer counts a reader's role as none.
    "workspace/organization.ts#assign workspaceMembers",
    "workspace/organization.ts#directory workspaceMembers",
    // An Audit row in each workspace the member opens, readers' included, as the password reset: it admits no one.
    "workspace/organization.ts#disableTwoFactor mine",
    // The workspaces whose items a person removed from the organization hands over, Read-only ones too: it admits no one.
    "workspace/organization.ts#rolesOf workspaceMembers",
    "workspace/organization.ts#transferOwnership workspaceMembers",
    // Managers only.
    "workspace/people.ts#managedWorkspaces workspaceMembers",
    // The workspace switcher's list, with the person's role in each.
    "workspace/people.ts#mine listMine",
    // The directory's procedure, for managers (`asManager`).
    "workspace/people.ts#people workspacePeopleRows",
    "workspace/people.ts#removeAssignments workspaceMembers",
    // The people directory, for the workspace's managers: its readers are in it, with their role.
    "workspace/people.ts#workspacePeopleRows workspaceMembers",
    // As the password reset.
    "workspace/profile.ts#auditPerson mine",
    // The row whose role an Admin replaces: a reader's too.
    "workspace/roles.ts#setRole workspaceMembers",
    "workspace/teams.ts#add canRead",
    "workspace/teams.ts#teamCandidates canRead",
    // Only whether they read only: in a team, never an Admin.
    "workspace/teams.ts#teamCandidates workspaceMembers",
    "workspace/teams.ts#teamPeople canRead",
    // Who it would make an Admin who reads only: refused by name.
    "workspace/teams.ts#updateAdmins workspaceMembers",
  ]);
});

/** Every comparison with `!== "member"` (or `!=`, either way round), as `file#declaration`. */
function notMembers(): string[] {
  const found: string[] = [];
  const isMember = (node: ts.Expression) => {
    const value = unwrap(node);
    return ts.isStringLiteralLike(value) && value.text === "member";
  };
  for (const { path, source } of files) {
    const visit = (node: ts.Node) => {
      if (
        ts.isBinaryExpression(node) &&
        [ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(node.operatorToken.kind) &&
        (isMember(node.left) || isMember(node.right))
      )
        found.push(`${relative(src, path)}#${owner(node)?.path ?? "?"}`);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

test("no role is told a manager's by not being a member's, which a reader's isn't either", () => {
  // Compare with "owner" and "manager" instead. The one here reads `listAuthorized`, which gives no reader.
  expect(notMembers()).toEqual(["connector/connect.ts#openable"]);
});
