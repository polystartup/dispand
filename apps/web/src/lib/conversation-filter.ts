/**
 * Whose conversations the sidebar shows in a workspace, as the person chose it on this device, in `localStorage`: their own
 * (`personal`, kept as no entry), those others share (`workspace`), or one agent's work (`agent:<id>`). Forgotten at sign-out,
 * so the next person on the browser starts from their own.
 */
export type ConversationFilter = "personal" | "workspace" | `agent:${string}`;

const PREFIX = "dispand.conversations.";

export function savedFilter(workspaceId: string): ConversationFilter {
  try {
    const value = localStorage.getItem(PREFIX + workspaceId);
    return value === "workspace" || value?.startsWith("agent:") ? (value as ConversationFilter) : "personal";
  } catch {
    return "personal";
  }
}

export function saveFilter(workspaceId: string, filter: ConversationFilter) {
  try {
    if (filter === "personal") localStorage.removeItem(PREFIX + workspaceId);
    else localStorage.setItem(PREFIX + workspaceId, filter);
  } catch {
    // Without storage the sidebar opens on the person's own next time.
  }
}

export function forgetConversationFilters() {
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith(PREFIX)) localStorage.removeItem(key);
  } catch {
    // Nothing was kept.
  }
}
