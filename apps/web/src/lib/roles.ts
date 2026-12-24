/** A person's role in a workspace, as `workspace.mine` gives it. */
export type Role = "owner" | "manager" | "member" | "reader";

/** Who manages a workspace: a manager or its owner, never a member or a reader. */
export const managesWorkspace = (role: Role | undefined) => role === "manager" || role === "owner";

/** A person who only reads the workspace: tables, their files and pages. */
export const isReader = (role: Role | undefined) => role === "reader";
