import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { PERMISSIONS } from "../db/schema.ts";

// Every procedure that gives more than the floor every member has says what it takes: a permission (`permittedTo`,
// decided by `can` alone), an admin right, or the organization's owner alone; a managers-only table keeps the manager
// role until tables take access lists. A new one fails here until it is classed.

const src = join(import.meta.dirname, "..");
const sources = readdirSync(src, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.ts$/.test(file) && !/(\.test|\.eval|test-support|upgrade-fixture)[^/]*\.ts$/.test(file) && !file.startsWith("evals/"))
  .sort();

type Gate = (typeof PERMISSIONS)[number] | "manager" | "admin" | "owner";

/** "file#procedure": what it takes. `admin`: an admin right, the organization's owner's until Admins can be joined. */
const GATES: Record<string, Gate> = {
  "agents/procedures.ts#closed": "oversee",
  "agents/procedures.ts#setCanWait": "settings",
  "agents/procedures.ts#setNativePlugins": "plugins",
  "audit/procedures.ts#daily": "audit",
  "audit/procedures.ts#download": "audit",
  "audit/procedures.ts#list": "audit",
  "data/tables.ts#setManagersOnly": "manager",
  "data/tables.ts#uses": "manager",
  "exports/confirm.ts#confirm": "owner",
  "exports/confirm.ts#confirmation": "owner",
  "exports/start.ts#exportPlan": "owner",
  "exports/start.ts#startExport": "owner",
  "harnesses/procedures.ts#create": "harnesses",
  "harnesses/procedures.ts#detect": "harnesses",
  "harnesses/procedures.ts#remove": "harnesses",
  "harnesses/procedures.ts#setLimit": "harnesses",
  "harnesses/procedures.ts#update": "harnesses",
  "imports/run.ts#importRun": "owner",
  "imports/start.ts#importDiscard": "owner",
  "imports/start.ts#importPart": "owner",
  "imports/start.ts#importReview": "owner",
  "imports/start.ts#importStatus": "owner",
  "pages/procedures.ts#closed": "oversee",
  "plugins/auto-update.ts#setAutoUpdate": "plugins",
  "plugins/marketplace-procedures.ts#addMarketplace": "plugins",
  "plugins/marketplace-procedures.ts#removeMarketplace": "plugins",
  "plugins/marketplace-procedures.ts#sync": "plugins",
  "plugins/procedures.ts#install": "plugins",
  "plugins/procedures.ts#resetOverride": "plugins",
  "plugins/procedures.ts#resolveConflict": "plugins",
  "plugins/procedures.ts#setUp": "plugins",
  "plugins/release-notes-job.ts#setReleaseNotes": "plugins",
  "plugins/servers.ts#addServer": "plugins",
  "plugins/setup-export.ts#exportSetup": "plugins",
  "plugins/uninstall-procedures.ts#uninstall": "plugins",
  "plugins/update-procedures.ts#applyTableChange": "plugins",
  "plugins/update-procedures.ts#approveNative": "plugins",
  "plugins/update-procedures.ts#update": "plugins",
  "questions/procedures.ts#letGoOn": "budgets",
  "runners/move.ts#move": "runners",
  "runners/procedures.ts#approvePairingProcedure": "runners",
  "runners/procedures.ts#installUpdate": "runners",
  "runners/procedures.ts#pairing": "runners",
  "runners/procedures.ts#refreshClis": "runners",
  "runners/procedures.ts#refusePairingProcedure": "runners",
  "runners/procedures.ts#revoke": "runners",
  "runners/procedures.ts#setPlanLimit": "budgets",
  "runners/procedures.ts#setup": "runners",
  "runners/procedures.ts#stopWaiting": "runners",
  "runners/procedures.ts#update": "runners",
  "skills/procedures.ts#closed": "oversee",
  "spending/procedures.ts#dropItems": "budgets",
  "spending/procedures.ts#setBudget": "budgets",
  "spending/procedures.ts#setJobLimit": "budgets",
  "spending/procedures.ts#setPrice": "budgets",
  "spending/procedures.ts#setTimeZone": "budgets",
  "spending/procedures.ts#topUp": "budgets",
  "tools/procedures.ts#add": "tools",
  "tools/procedures.ts#addFromCatalog": "tools",
  "tools/procedures.ts#closed": "tools",
  "tools/procedures.ts#create": "tools",
  "tools/procedures.ts#installFromCatalog": "tools",
  "tools/procedures.ts#remove": "tools",
  "triggers/procedures.ts#closed": "oversee",
  "workflows/procedures.ts#closed": "oversee",
  "workflows/procedures.ts#closedWorkflows": "oversee",
  "workflows/procedures.ts#stopClosed": "oversee",
  "workspace/automations.ts#setAutomationsHeld": "budgets",
  "workspace/invitations.ts#inviteToWorkspaces": "owner",
  "workspace/lifecycle.ts#create": "owner",
  "workspace/lifecycle.ts#rename": "settings",
  "workspace/organization.ts#archiveMember": "owner",
  "workspace/organization.ts#archived": "owner",
  "workspace/organization.ts#assign": "admin",
  "workspace/organization.ts#cancelReadying": "owner",
  "workspace/organization.ts#deleteWorkspace": "owner",
  "workspace/organization.ts#directory": "owner",
  "workspace/organization.ts#disableTwoFactor": "owner",
  "workspace/organization.ts#markRunnerGone": "owner",
  "workspace/organization.ts#ownedByMember": "owner",
  "workspace/organization.ts#readyWorkspace": "owner",
  "workspace/organization.ts#removeMember": "owner",
  "workspace/organization.ts#rename": "owner",
  "workspace/organization.ts#restoreMember": "owner",
  "workspace/organization.ts#retention": "owner",
  "workspace/organization.ts#setHeld": "owner",
  "workspace/organization.ts#setRetention": "owner",
  "workspace/organization.ts#stopAtWork": "owner",
  "workspace/organization.ts#transferOwnership": "owner",
  "workspace/organization.ts#unassign": "admin",
  "workspace/organization.ts#workLeft": "owner",
  "workspace/organization.ts#workspaceDeletion": "owner",
  "workspace/procedures.ts#setCheckpoint": "budgets",
  "workspace/procedures.ts#setFilesLimit": "settings",
  "workspace/procedures.ts#setStrictPermissions": "settings",
  "workspace/system.ts#status": "settings",
  "workspace/teams.ts#createTeam": "teams",
  "workspace/teams.ts#deleteTeam": "teams",
  "workspace/teams.ts#teamCandidates": "teams",
  "workspace/teams.ts#updateTeam": "teams",
};

/** Each use of a gated procedure base, by the constant it makes or the function it is in. */
function gates(): Record<string, string> {
  const found: Record<string, string> = {};
  for (const file of sources) {
    if (file === "rpc/context.ts") continue;
    const text = readFileSync(join(src, file), "utf8");
    for (const m of text.matchAll(/(?:const (\w+) =\s*)?\b(?:permittedTo\("(\w+)"\)|(managerProcedure|orgOwnerProcedure)(?!\w))/g)) {
      if (
        /^import\b/m.test(text.slice(text.lastIndexOf("\n", m.index) + 1, m.index + 1)) ||
        /^\s*[a-zA-Z]+,?$/.test(text.slice(text.lastIndexOf("\n", m.index) + 1, text.indexOf("\n", m.index)))
      )
        continue;
      const name = m[1] ?? [...text.slice(0, m.index).matchAll(/(?:const|function) (\w+)/g)].at(-1)?.[1];
      found[`${file}#${name}`] = m[2] ?? (m[3] === "managerProcedure" ? "manager" : "owner");
    }
  }
  return found;
}

test("gates › every gated procedure is classed: a permission, an admin right, the owner alone, or a managers-only table", () => {
  const found = gates();
  const classed = Object.fromEntries(Object.entries(GATES).map(([k, g]) => [k, g === "admin" ? "owner" : g]));
  expect(found).toEqual(classed);
});

test("gates › every permission takes over some of today's gates", () => {
  expect(PERMISSIONS.filter((p) => !Object.values(GATES).includes(p))).toEqual(["people"]);
});
