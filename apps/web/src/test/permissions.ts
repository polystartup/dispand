import type { Permission } from "../lib/workspace.tsx";

const EVERY: Record<Permission, true> = {
  people: true,
  teams: true,
  audit: true,
  budgets: true,
  settings: true,
  tools: true,
  plugins: true,
  runners: true,
  harnesses: true,
  oversee: true,
};

/** Every permission, as the server lists them. */
export const ALL_PERMISSIONS = Object.keys(EVERY) as Permission[];

/** What a person of each of today's roles holds while no team gives other permissions: the server's answer, for fixtures. */
export const permissionsAt = (role: string): Permission[] => (role === "owner" || role === "manager" ? [...ALL_PERMISSIONS] : []);
