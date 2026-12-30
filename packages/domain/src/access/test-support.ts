import { call } from "@orpc/server";
import type { InitialContext } from "../rpc/context.ts";
import { router } from "../rpc/router.ts";

type Settable = "agent" | "trigger" | "page" | "workflow" | "skill" | "runner" | "harness";
type Subject = { userId: string } | { teamId: string } | { everyone: true };
type Change = { kind: Settable; id: string; access: "private" | "workspace" | "custom"; grants: { subject: Subject; level: "view" | "edit" | "manage" }[] };

const both = (change: Change, second?: Change) => ({ ...change, ...(second ? { with: second } : {}) });

/** What the dialog's check says of a change, saved with `second` or alone: of its own item. */
export const previewOf = async (context: InitialContext, change: Change, second?: Change) =>
  (await call(router.access.preview, both(change, second), { context })).items[0]!;

/** A change, and `second` with it, each with the version its check gave: what the dialog saves. */
export async function checked(context: InitialContext, change: Change, second?: Change) {
  const { items } = await call(router.access.preview, both(change, second), { context });
  return { ...change, version: items[0]!.version, ...(second ? { with: { ...second, version: items[1]!.version } } : {}) };
}

/** Sets who may open an item as its dialog does: checked first, for the versions the save is checked against; `with` saved along. */
export async function setAccess(
  context: InitialContext,
  kind: Settable,
  id: string,
  access: "private" | "workspace",
  { with: second, ...extra }: { with?: Change; takeOver?: boolean } = {},
) {
  return call(router.access.set, { ...(await checked(context, { kind, id, access, grants: [] }, second)), ...extra }, { context });
}
