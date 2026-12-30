// What the "Who has access" dialog reads and sends. The server's procedures aren't settled yet: the dialog takes them as
// `AccessApi`, and the page that mounts it binds them to `orpc`.

export type AccessKind = "agent" | "trigger" | "workflow" | "table" | "page" | "skill" | "account" | "runner" | "harness" | "conversation";
export type Access = "private" | "workspace" | "custom";
/** Each level includes the ones before it. */
export type Level = "view" | "edit" | "manage";
/** One line of a Custom list: a person, a team, or everyone who can open the workspace. */
export type Subject = { userId: string } | { teamId: string } | { everyone: true };
export type Grant = { subject: Subject; level: Level };
export type Item = { kind: AccessKind; id: string };

/** An item's access as it is now. */
export type AccessState = {
  /** Changes with every save: a save sent from an older one is refused as changed meanwhile. */
  version: string;
  name: string;
  owner: { userId: string; name: string };
  access: Access;
  /** What Workspace gives everyone for this kind of item. */
  gives: Level;
  /** The Custom list, the owner left out (they always manage access). Empty unless `access` is custom. */
  grants: Grant[];
  /** Whether the caller may change who has access. */
  manage: boolean;
  /** Who is asking: their own line reads "you", and Make it mine shows when they manage but don't own it. */
  you: string;
  /** The name of the workspace, for "Everyone in …". */
  workspace: string;
};

/** Whom a list can name, never their e-mails. */
export type Directory = {
  people: { userId: string; name: string; readOnly: boolean }[];
  teams: { teamId: string; name: string; people: string[] }[];
};

/** A change, as the dialog would save it. */
export type AccessChange = Item & { version: string; access: Access; grants: Grant[]; takeOver: boolean };

/** What a change would do, read before saving. Items the caller can't open are counted, never named. */
export type AccessPreview = {
  losing: { names: string[]; others: number };
  /** Items that use this one and are open to people who would lose it: they will stop for those people. */
  using: { names: string[]; restricted: number };
  /** Agents and workflows that would stop changing this item, for everyone. */
  stopChanging: number;
  /** The caller would no longer manage this item's access. */
  selfLosesManage: boolean;
};

/** A save refused because people it lets in can't open something the item uses: nothing was saved. */
export type AccessRefusal = {
  /** Who is short, by name, then how many more. */
  people: { names: string[]; others: number };
  /** The lines to add, at Can view, to give them access to what they can't open. */
  missing: Subject[];
  /** What they can't open. `manage` says whether the caller may change its access, else `manager` is whom to ask. */
  items: { kind: AccessKind; id: string; name: string; manage: boolean; manager: string | null }[];
  /** How many items they can't open that the caller can't open either. */
  restricted: number;
  /** This item's change narrowed to the people who can open everything it uses. */
  fit: { access: Access; grants: Grant[] };
};

export type SaveResult = { ok: true; version: string } | { ok: false; reason: "changed" } | { ok: false; reason: "refused"; refusal: AccessRefusal };

export type AccessApi = {
  get: (item: Item) => Promise<AccessState>;
  directory: () => Promise<Directory>;
  preview: (change: Omit<AccessChange, "version" | "takeOver">) => Promise<AccessPreview>;
  /** Saves the change, and `with` in the same transaction: the other item the refusal opened. */
  save: (change: AccessChange & { with?: AccessChange }) => Promise<SaveResult>;
};
