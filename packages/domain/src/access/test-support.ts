import { call } from "@orpc/server";
import type { InitialContext } from "../rpc/context.ts";
import { router } from "../rpc/router.ts";

type Settable = "agent" | "trigger" | "page";

/** Sets who may open an item as its dialog does: read first, for the version the save is checked against. */
export async function setAccess(context: InitialContext, kind: Settable, id: string, access: "private" | "workspace", extra: object = {}) {
  const { version } = await call(router.access.get, { kind, id }, { context });
  return call(router.access.set, { kind, id, access, grants: [], version, ...extra }, { context });
}
