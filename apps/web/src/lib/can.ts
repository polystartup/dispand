import { type Permission, useWorkspaces } from "./workspace.tsx";

/** Whether the person holds `permission` in the tab's workspace, as the server decided when the page opened. */
export const useCan = (permission: Permission): boolean => useWorkspaces().current?.permissions.includes(permission) ?? false;
