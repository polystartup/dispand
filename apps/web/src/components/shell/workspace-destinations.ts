import type { FileRoutesByTo } from "../../routeTree.gen.ts";
import type { Permission } from "../../lib/workspace.tsx";

/** Each alias takes search to its actual section, including the URLs people have bookmarked. */
type Destination = { to: keyof FileRoutesByTo; label: string };
export const pluginResourceTabs = [
  { to: "/settings/tools", label: "nav.tools" },
  { to: "/settings/skills", label: "nav.skills" },
] as const;
export const dataResourceTabs = [
  { to: "/settings/data", label: "nav.tables" },
  { to: "/settings/memory", label: "nav.memory" },
] as const;

export const workspaceDestinations = [
  { to: "/work", label: "nav.work", aliases: [] },
  {
    to: "/settings/agents",
    label: "nav.agents",
    aliases: [
      { to: "/settings/agents", label: "nav.agentTriggers" },
      { to: "/settings/agents", label: "nav.agentJobs" },
    ],
  },
  { to: "/settings/data", label: "nav.data", aliases: dataResourceTabs },
  {
    to: "/settings/workflows",
    label: "nav.workflows",
    aliases: [
      { to: "/settings/workflows", label: "nav.workflowStarts" },
      { to: "/settings/workflows/runs", label: "nav.runs" },
    ],
  },
  { to: "/settings/pages", label: "nav.pages", aliases: [] },
  { to: "/audit", label: "nav.audit", permission: "audit", aliases: [] },
  {
    to: "/settings/plugins",
    label: "nav.plugins",
    aliases: [{ to: "/settings/plugins", label: "nav.discover" }, { to: "/settings/plugins/installed", label: "nav.installed" }, ...pluginResourceTabs],
  },
  { to: "/settings/harnesses", label: "nav.harnesses", aliases: [{ to: "/settings/harnesses/runners", label: "nav.runners" }] },
  { to: "/settings/people", label: "nav.people", aliases: [] },
  { to: "/settings/spending", label: "nav.spending", aliases: [] },
  { to: "/settings/connected-apps", label: "nav.connectedApps", aliases: [] },
  { to: "/settings/system", label: "nav.system", permission: "settings", aliases: [] },
] as const satisfies readonly (Destination & { permission?: Permission; aliases: readonly Destination[] })[];

/** The destinations shown to a person holding `permissions`: one that takes a permission only to who holds it. */
export function visibleWorkspaceDestinations(permissions: readonly Permission[]) {
  return workspaceDestinations.filter((item) => !("permission" in item) || permissions.includes(item.permission));
}
