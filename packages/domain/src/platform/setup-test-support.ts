import { call } from "@orpc/server";
import { expect } from "vitest";
import { router } from "../rpc/router.ts";
import type { ownerContext } from "../runners/test-support.ts";
import { nextStep } from "./setup-next.ts";

type Context = Awaited<ReturnType<typeof ownerContext>>;

/**
 * Whether the setup of `runId` is in the caller's Inbox, once it is checked against its card: the entry holds what the card
 * reads, it is there exactly when a step is theirs to do (but after a "Not now"), and the bell counts as many as are listed.
 */
export async function inInbox(context: Context, runId: string, { manages = true, postponed = false } = {}): Promise<boolean> {
  const card = await call(router.tools.setupReadiness, { runId }, { context });
  const entries = await call(router.questions.setups, undefined, { context });
  const entry = entries.find((e) => e.runId === runId);
  expect(!!entry).toBe(nextStep(card, manages) !== null && !postponed);
  if (entry) expect(entry.setup).toEqual(card);
  // Its card's waiting Questions are items of their own.
  expect(await call(router.questions.count, undefined, { context })).toEqual({ count: entries.length + card.waiting });
  return !!entry;
}
