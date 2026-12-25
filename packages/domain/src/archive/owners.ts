import { type HistoryKind, kindOf, refuse } from "./format.ts";
import type { Ids } from "./held.ts";
import type { HistoryRecord } from "./history.ts";
import { numberOf, Owners, Seen, SEEN_BYTES } from "./numbers.ts";

/** What the product finds by its id alone, so that it is of one Job, whoever names it. */
const OF_JOB = ["messages", "questions", "proposals"] as const;
/** The runner's sessions a step may name: its own, and the one it waits to end. */
const SESSIONS_OF_STEP = 2;
/** The bytes held of each record, in the arrays below. */
export const OWNER_BYTES = {
  // And its folder on its runner.
  steps: (SESSIONS_OF_STEP + 1) * SEEN_BYTES,
  sessions: 4,
  messages: 4,
  // Its Job, and the one it consulted.
  questions: 4 + 4,
  proposals: 4,
};
/** Of a question several Jobs say they were made for: no place is as high. */
const MANY = 2 ** 32 - 1;

/**
 * Gives the check that refuses a record of the history that names one of another Job where the product finds it by its id
 * alone: a session, which takes what is sent to it, a session's folder, a question's answer, a proposal, a file's bytes. An artifact, and any other
 * Job, is read with its reader's own rights. Asked of each record in the order of `KINDS`, once its step's Job is known. A Job
 * and a step are told by one more than their place: 0 for none.
 */
export function ownerChecker(
  ids: Record<(typeof OF_JOB)[number] | "jobs" | "steps" | "sessions", Ids>,
  room: (kind: "steps") => number,
  jobs: { ofFile: (id: string) => number; ofStep: (place: number) => number | undefined; conversationOf: (place: number) => number | undefined },
) {
  /** One more than the place of the Job each of these is of, at its own, as the first that names it says: 0 until one does. */
  const jobOf = Object.fromEntries(OF_JOB.map((kind) => [kind, new Uint32Array(ids[kind].size)])) as Record<(typeof OF_JOB)[number], Uint32Array>;
  /** One more than the place of each session's step, alike; and a runner's sessions, which have no record. */
  const stepOfSession = new Uint32Array(ids.sessions.size);
  const runnerSessions = new Owners(SESSIONS_OF_STEP * room("steps"));
  /** Each step's folder on its runner, which goes on with a CLI's session found there: in another step's, that one's transcript. */
  const runKeys = new Seen(room("steps"));
  /** One more than the place of the Job a question says it was made for, at the question's; `MANY` for several. */
  const consulted = new Uint32Array(ids.questions.size);
  /** Refuses a message, a question or a proposal that a record of the Job `job` names, and another Job has. Its own record says whose it is. */
  function checkOwner(record: string, at: string, id: string | null | undefined, job: number): void {
    const kind = OF_JOB.find((of) => of === kindOf(id));
    if (!kind) return;
    const place = ids[kind].place(id!);
    const owner = jobOf[kind][place]!;
    if (owner === 0 || id === record) jobOf[kind][place] = job;
    if (owner !== 0 && owner !== job) refuse("archive.record", { record, at });
  }
  /** Refuses a session that a record of the step `step` names, and another step has. */
  function checkSession(record: string, at: string, id: string | null | undefined, step: number): void {
    if (!id) return;
    if (kindOf(id) !== "sessions") {
      // Only a step's is kept: a question may name one its step has left.
      const owner = kindOf(record) === "steps" ? runnerSessions.first(numberOf(id), step) : (runnerSessions.of(numberOf(id)) ?? step);
      if (owner !== step) refuse("archive.record", { record, at });
      return;
    }
    const place = ids.sessions.place(id);
    const owner = stepOfSession[place]!;
    if (owner === 0 || id === record) stepOfSession[place] = step;
    if (owner !== 0 && owner !== step) refuse("archive.record", { record, at });
  }
  /** Refuses a file of another Job, or of none, in what a chat gives its model: its bytes are read by its id alone. */
  function checkFilesOf(record: string, at: string, files: { fileId: string }[], job: number | undefined): void {
    // Its session wasn't checked, which has a problem of its own.
    if (!job) return;
    if (files.some(({ fileId }) => kindOf(fileId) === "files" && jobs.ofFile(fileId) !== job)) refuse("archive.record", { record, at });
  }
  return function checkOwners<K extends HistoryKind>(kind: K, record: HistoryRecord<K>): void {
    const { id } = record;
    const placeOf = (kind: "jobs" | "steps", id: string | null) => ids[kind].place(id ?? "") + 1;
    const made = record as HistoryRecord<HistoryKind>;
    const job = "jobId" in made && kindOf(made.jobId) === "jobs" ? placeOf("jobs", made.jobId) : 0;
    checkOwner(id, "jobId", id, job);
    if (kind === "jobs") {
      const { trigger } = record as HistoryRecord<"jobs">;
      if (trigger.type !== "consult" || kindOf(trigger.questionId) !== "questions") return;
      const place = ids.questions.place(trigger.questionId);
      consulted[place] = consulted[place] === 0 ? placeOf("jobs", id) : MANY;
    }
    if (kind === "steps") {
      const { sessionId, start, resumeAfter, codexInputId } = record as HistoryRecord<"steps">;
      const step = placeOf("steps", id);
      if (start && start.sessionId !== sessionId) refuse("archive.record", { record: id, at: "start.sessionId" });
      if (start && !runKeys.add(start.runKey)) refuse("archive.record", { record: id, at: "start.runKey" });
      checkSession(id, "sessionId", sessionId, step);
      checkSession(id, "resumeAfter.sessionId", resumeAfter?.sessionId, step);
      checkOwner(id, "codexInputId", codexInputId, job);
    }
    if (kind === "messages") checkFilesOf(id, "files", (record as HistoryRecord<"messages">).files, job);
    if (kind === "queued") {
      const { messageId, files } = record as HistoryRecord<"queued">;
      checkOwner(id, "messageId", messageId, job);
      checkFilesOf(id, "files", files, job);
    }
    if (kind === "sessions") {
      const { stepId, queued } = record as HistoryRecord<"sessions">;
      const owner = jobs.ofStep(placeOf("steps", stepId) - 1);
      const step = placeOf("steps", stepId);
      checkSession(id, "stepId", id, step);
      for (const { files, messageId } of queued) {
        checkFilesOf(id, "queued.files", files, owner);
        if (owner) checkOwner(id, "queued.messageId", messageId, owner);
      }
    }
    if (kind === "transcript") {
      const item = record as HistoryRecord<"transcript">;
      if (item.role !== "user") return;
      const owner = jobs.ofStep(stepOfSession[ids.sessions.place(item.sessionId)]! - 1);
      checkFilesOf(id, "files", item.files, owner);
      if (owner) checkOwner(id, "messageId", item.messageId, owner);
    }
    if (kind === "questions") {
      const { stepId, sessionId, proposalId, status, consultJobId } = record as HistoryRecord<"questions">;
      checkSession(id, "sessionId", sessionId, placeOf("steps", stepId));
      checkOwner(id, "proposalId", proposalId, job);
      // One answered is past the reach of the Job it consulted.
      if (status !== "pending") return;
      const to = placeOf("jobs", consultJobId);
      const isAsked = consulted[ids.questions.place(id)] === to && (to === 0 || jobs.conversationOf(to - 1) === jobs.conversationOf(job - 1));
      if (!isAsked) refuse("archive.record", { record: id, at: "consultJobId" });
    }
    if (kind === "proposals") checkOwner(id, "questionId", (record as HistoryRecord<"proposals">).questionId, job);
    if (kind === "setupSteps") {
      const { manager } = record as HistoryRecord<"setupSteps">;
      checkOwner(id, "manager.fromId", manager?.fromId, job);
      checkOwner(id, "manager.proposalId", manager?.proposalId, job);
    }
  };
}
