import type { Kind } from "./format.ts";

/** Reads one record, or the manifest, of a format as the next format has it. The record is still unchecked. */
type Upgrade = (kind: Kind | "manifest", record: unknown) => unknown;

/** The step at `n` reads format `n + 1` as format `n + 2`. None yet: there is one format. */
export const UPGRADES: Upgrade[] = [];

/** A record of format `from` as the current format has it. */
export const upgraded = (kind: Kind | "manifest", record: unknown, from: number, steps = UPGRADES): unknown =>
  steps.slice(from - 1).reduce((record, step) => step(kind, record), record);
