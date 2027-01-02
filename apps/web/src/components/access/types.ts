// What the "Who has access" dialog reads and sends: the shapes of `access.get`, `access.directory`, `access.preview` and
// `access.set` (`packages/domain/src/access/procedures.ts`). The dialog takes them as `AccessApi`, bound to `orpc` by
// `accessApi` and to a fake in its tests.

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
  /** Opaque, changes with every save: a save sent from an older one is answered `changed`. */
  version: string;
  name: string;
  /** Null once its owner has left the workspace. */
  owner: { userId: string; name: string } | null;
  /** Whether an owner is there but not shown to the caller: who registered a runner or harness (`HELD`). */
  ownerHidden?: boolean;
  access: Access;
  /** The settings a save of this item may take now; only these are offered. */
  settings: Access[];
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
  /** The built-in teams, without their people: who is a manager isn't the directory's to say. */
  builtins: { teamId: string; builtin: "admins" | "managers" | "members" }[];
};

/** A change, before it is checked. */
export type AccessDraft = Item & { access: Access; grants: Grant[] };

/** A change, as the dialog saves it: with the version its check gave (`AccessPreview.version`). */
export type AccessChange = AccessDraft & { version: string; takeOver: boolean };

/** What the check says of the item's own kind (`packages/domain/src/access/notes.ts`), and what its save acts on. */
export type AccessNotes = {
  /** Opening a private agent: whether it has memory, and whether the caller has private triggers on it. */
  opening?: { memory: boolean; triggers: boolean } | null;
  /** A trigger of its owner's private accounts, to its owner: their accounts connected now, those its save opens it to. */
  accounts?: { tool: string; signIn: string; name: string }[] | null;
  /** Of those, the tools whose sign-in stopped working: a change of its access ends their use. */
  dropped?: string[];
  /** Opening a private trigger: what goes, and the table changes that wait. */
  drops?: { waiting: number; polls: boolean; changes?: number } | null;
  /** Opening a private poll or webhook: all it collected goes. */
  opensItems?: boolean;
  /** A model key made Private: the key it holds goes. */
  keyGoes?: boolean;
};

/**
 * What a kind adds to the dialog: what choosing `access` means for it, said from its check's notes alone (undefined until the
 * change is checked), and what to read again once saved. `close` closes the dialog, for a link away from it.
 */
export type Extra = {
  notes?: (access: Access, state: AccessState, notes: AccessNotes | undefined, close: () => void) => React.ReactNode;
  onSaved?: () => void;
};

/** The notes of each kind, for the other item a refusal opens as well as for the item itself. */
export type ExtraOf = (item: Item) => Extra | undefined;

/**
 * One item's check: what its change would do, read before saving, at most five names, then a count (items the caller can't open
 * are counted, never named); what its kind says; and the version of all that, which its save sends.
 */
export type AccessPreview = Item & {
  /** Changes with anything above or the item: a save sent with another one is answered `changed`. */
  version: string;
  losing: { names: string[]; others: number };
  /** Items that use this one and are open to people who would lose it: they will stop for those people. */
  using: { names: string[]; restricted: number };
  /** Agents and workflows that would stop changing this item, for everyone. */
  stopChanging: number;
  /** The caller would no longer manage this item's access. */
  selfLosesManage: boolean;
  /** Made private by someone else, it is its owner's, named here: null otherwise. */
  privateTo: string | null;
  /** What saving it would answer: said as the setting is chosen, with its ways out, and Save stays off. */
  refused: AccessRefusal | null;
  notes: AccessNotes;
};

/** A save refused because people it lets in can't open something the item uses: nothing was saved. */
export type AccessRefusal = {
  /** Who is short, by name, then how many more. */
  people: { names: string[]; others: number };
  /** How many more Managers or Members let in, whose people the dialog never shows: counted, some of them perhaps named too. */
  counted?: number;
  /** The lines to add, at Can view, to give them access to what they can't open. */
  missing: Subject[];
  /** What they can't open. `manage` says whether the caller may change its access, else `manager` is whom to ask. */
  items: { kind: AccessKind; id: string; name: string; manage: boolean; manager: string | null }[];
  /** How many items they can't open that the caller can't open either. */
  restricted: number;
  /** This item's change narrowed to the people who can open everything it uses. */
  fit: { access: Access; grants: Grant[] };
};

export type SetResult = { version: string } | { changed: true } | { refused: AccessRefusal };

export type AccessApi = {
  /** Rejects with code NOT_FOUND for an item the caller can't open, whether or not it exists. */
  get: (item: Item) => Promise<AccessState>;
  directory: () => Promise<Directory>;
  /** Checks the change, and `with`, the other item a refusal opened, as saved with it: one check for each, the change's first. */
  preview: (change: AccessDraft & { with?: AccessDraft; takeOver?: boolean }) => Promise<{ items: AccessPreview[] }>;
  /** Saves the change, and `with` in the same transaction, each with the version its check gave. */
  set: (change: AccessChange & { with?: Omit<AccessChange, "takeOver"> }) => Promise<SetResult>;
};
