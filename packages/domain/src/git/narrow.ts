import { GIT_RELAY_PROTOCOL } from "@dispand/runner-protocol";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { jobNarrowings, stepRuns } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { runnerSession } from "../platform/files-read.ts";
import { type RunnerHub, RunnerRequestFailed } from "../runners/hub.ts";

// A Job that opened a repository that isn't public holds private code: from then on, its sessions reach outside only the
// package registries below, by name, over TLS (`session.narrow`, protocol 65). The server decides and stores it first;
// the runner's proxy enforces it for every worker of the session; each later start of the Job carries it (`narrowedHosts`).

/**
 * What a plain install needs from each default registry: npm; PyPI's index and files; crates.io's sparse index and
 * downloads; Go's module proxy and checksum database; Maven Central; RubyGems and its compact index.
 */
export const REGISTRY_HOSTS = [
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "index.crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "repo.maven.apache.org",
  "rubygems.org",
  "index.rubygems.org",
];

/** What the agent is told once its Job is narrowed: where its session may still go, so it doesn't keep trying elsewhere. */
export const NARROWED_NOTE =
  "This Job now holds private code, so for the rest of the Job its session reaches the internet only at the package registries (npm, PyPI, crates.io, the Go proxy, Maven Central, RubyGems) and Dispand, and its browser opens only this session's own app.";

const CANT = "This Job's runner couldn't limit its session's internet access, so the private repository wasn't opened: try again in a moment.";

/** The hosts a session of the Job of `sessionId` starts narrowed to, or none when the Job holds no private code. */
export async function narrowedHosts(db: Db, sessionId: string): Promise<string[] | null> {
  const [held] = await db
    .select({ runId: jobNarrowings.runId })
    .from(jobNarrowings)
    .innerJoin(stepRuns, eq(stepRuns.runId, jobNarrowings.runId))
    .where(eq(stepRuns.sessionId, sessionId))
    .limit(1);
  return held ? [...REGISTRY_HOSTS] : null;
}

/** Narrows the Job's session on its runner, which must say it did: null once it holds, else why not, for the agent. */
export async function narrowJob(db: Db, hub: RunnerHub, runId: string): Promise<string | null> {
  const session = await runnerSession(db, runId);
  if (!session?.sessionId || !session.runnerId || (session.protocol ?? 0) < GIT_RELAY_PROTOCOL) return CANT;
  try {
    const reply = await hub.narrowSession(session.runnerId, {
      type: "session.narrow",
      requestId: newId("req"),
      sessionId: session.sessionId,
      hosts: [...REGISTRY_HOSTS],
    });
    return reply.error ?? null;
  } catch (err) {
    if (err instanceof RunnerRequestFailed) return CANT;
    throw err;
  }
}

/** Whether the Job's page says it is narrowed: it holds private code, and a runner said it narrowed its session. */
export async function jobNarrowed(db: Db, runId: string): Promise<boolean> {
  return (await db.$count(jobNarrowings, and(eq(jobNarrowings.runId, runId), eq(jobNarrowings.confirmed, true)))) > 0;
}
