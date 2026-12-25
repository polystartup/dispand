import { z } from "zod";

const Bytes = z.int().min(0);

/**
 * The runner's disk (protocol 61), sent after its `hello` and after each cleanup sweep: the server keeps the latest. Numbers
 * only, never a path or a run key. Not acked.
 */
export const RunnerDiskMessage = z
  .object({
    type: z.literal("runner.disk"),
    /** The file system of the runner's first root. */
    freeBytes: Bytes,
    totalBytes: Bytes,
    /** What its run folders hold, as its last sweep summed them: null, not measured yet, until the first one since it started has. */
    runsBytes: Bytes.nullable(),
    /** Null while cleanup is off. */
    keepRunsDays: z.int().min(0).nullable(),
  })
  .refine((d) => d.freeBytes <= d.totalBytes, "more free bytes than the disk has");
export type RunnerDiskMessage = z.infer<typeof RunnerDiskMessage>;
