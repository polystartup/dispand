import type { ToolAction } from "../tools/mcp.ts";

// The actions Dispand serves itself on a catalog tool: listed with its server's (`listedAt`, `fromEntry`), checked as any of
// its actions (Run, Ask, Off, limits), and never sent to its server (`InstalledTools`).

export const CHECKOUT_REPOSITORY = "checkout_repository";

const checkout: ToolAction = {
  name: CHECKOUT_REPOSITORY,
  description:
    "Opens a repository for this Job and answers the `git clone` command to run in your session. The clone, and later fetches, go through Dispand with this tool's account: only repositories opened this way can be cloned. Pushing isn't available yet.",
  inputSchema: {
    type: "object",
    properties: {
      repository: { type: "string", description: "The repository as owner/name, such as octo-org/api." },
      ref: { type: "string", description: "A branch or tag to check out. Without it, the repository's default branch." },
    },
    required: ["repository"],
    additionalProperties: false,
  },
};

/** What Dispand serves on a tool of the catalog entry `catalogId`. */
export function servedActions(catalogId: string | null): ToolAction[] {
  return catalogId === "github" ? [checkout] : [];
}

/** Whether `action` of a tool of `catalogId` is Dispand's to answer. */
export const isServed = (catalogId: string | null, action: string) => servedActions(catalogId).some((a) => a.name === action);

/** A listing of the tool's server, with what Dispand serves on it added after; a name its server lists stays its server's. */
export function withServed<T extends { name: string }>(catalogId: string | null, listed: T[]): (T | ToolAction)[] {
  return [...listed, ...servedActions(catalogId).filter((a) => !listed.some((l) => l.name === a.name))];
}
