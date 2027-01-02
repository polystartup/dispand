import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import type { RunSnapshot } from "../../lib/run-state.ts";

type Proof = NonNullable<RunSnapshot["run"]["proof"]>[number];
type Correcting = { try: number; of: number } | null | undefined;

/**
 * What was checked of a Job's result (`jobs/proof.ts`): Dispand's own checks, passed or not, then what its agent says,
 * as its own words, never as checked. Nothing when it has neither.
 */
export function RunProof({ proof, correcting }: { proof: Proof[] | undefined; correcting?: Correcting }) {
  const { t } = useTranslation("runs");
  const format = useFormat();
  const hasWrote = !!proof?.some((p) => p.kind === "wrote");
  const tables = useQuery({ ...orpc.tables.list.queryOptions(), enabled: hasWrote });
  const accepted = proof?.some((p) => p.kind === "check" && p.decided?.outcome === "accepted");
  // Its decider by name, from the workspace's people: someone who left has none.
  const people = useQuery({ ...orpc.agents.people.queryOptions(), enabled: !!accepted });
  if (!proof?.length) return null;
  const tableName = (id: string) => tables.data?.find((x) => x.id === id)?.name ?? t("proof.aTable");
  const checks = proof.filter((p) => p.kind !== "claim" && p.kind !== "published");
  // The check its agent corrects: its end's last one, not one of its own early ones (`check_now`).
  const fixing = correcting ? checks.findLast((p) => p.kind === "check" && !p.early) : undefined;
  const claims = proof.filter((p) => p.kind === "claim");
  // What its publish_branch pushed: the commit, and whether GitHub, read back, had it. Never a check.
  const published = proof.filter((p) => p.kind === "published");
  const checkLine = (p: Extract<Proof, { kind: "check" }>) => {
    // A branch its agent chose goes with the Job's content: the line then names the commit alone.
    const of = { sha: p.sha?.slice(0, 7), branch: p.branch, ...(p.branch ? {} : { context: "noBranch" }) };
    if (p.at === null) return t(p.github ? "proof.githubWaiting" : "proof.checking", of);
    // Its reason is the runner's own sentence ("The check couldn't run: …"), or the server's for GitHub's checks.
    if (p.error) return p.error;
    if (p.github) return t(p.passed ? "proof.githubPassed" : "proof.githubFailed", of);
    if (p.timedOut) return t("proof.checkTimedOut", of);
    return t(p.passed ? "proof.checkPassed" : "proof.checkFailed", { ...of, code: p.exitCode });
  };
  // Its person's decision at the end of its tries, under the check it is about: accepting is never proof.
  const decidedLine = (p: Extract<Proof, { kind: "check" }>) => {
    const d = p.decided;
    if (!d) return null;
    if (d.outcome === "failed") return t("proof.markedFailed", { when: format.dateTimeSeconds(d.at) });
    const name = people.data ? (people.data.find((x) => x.id === d.by)?.name ?? t("formerMember")) : t("someone");
    return t("proof.accepted", { name, when: format.dateTimeSeconds(d.at) });
  };
  const line = (p: Exclude<Proof, { kind: "claim" | "published" }>) =>
    p.kind === "check"
      ? checkLine(p)
      : p.kind === "wrote"
        ? t(p.passed ? "proof.wrote" : "proof.wroteNot", { table: tableName(p.tableId) })
        : t(p.passed ? "proof.row" : p.version === null ? "proof.rowGone" : "proof.rowNot");
  return (
    <section aria-labelledby="run-proof" className="mb-6 rounded-2xl bg-surface px-5 py-4 shadow-card">
      <h2 id="run-proof" className="text-[16px] font-medium">
        {t("proof.title")}
      </h2>
      <ul className="mt-2 flex flex-col divide-y divide-[var(--line)]">
        {checks.map((p, i) => (
          <li key={`c${i}`} className="py-2">
            <p className={`break-words text-[14px] font-medium ${p.passed || p.at === null ? "" : "text-danger"}`}>{line(p)}</p>
            <p className="text-[13px] text-muted">
              {p.at !== null
                ? t(
                    p.kind === "check" && p.github?.imported
                      ? "proof.githubImported"
                      : p.kind === "check" && p.github && p.passed !== null
                        ? "proof.byGithub"
                        : "proof.byDispand",
                    { when: format.dateTimeSeconds(p.at) },
                  )
                : p.kind === "check" && t("proof.checkStarted", { when: format.dateTimeSeconds(p.startedAt) })}
            </p>
            {p.kind === "check" && p.early && <p className="text-[13px] text-muted">{t("proof.early")}</p>}
            {p === fixing && correcting && <p className="text-[13px] font-medium">{t("proof.correcting", { n: correcting.try, of: correcting.of })}</p>}
            {p.kind === "check" && p.decided && <p className="text-[13px] font-medium">{decidedLine(p)}</p>}
            {/* An agent the trigger names sent it back: its guidance is its own words, never the person's, nor proof. */}
            {p.kind === "check" &&
              p.sentBack?.map((b, j) => (
                <div key={`s${j}`} className="mt-1">
                  <p className="text-[13px] font-medium">{t("proof.sentBack", { name: b.name, when: format.dateTimeSeconds(new Date(b.at)) })}</p>
                  {b.guidance && (
                    <blockquote className="mt-1 whitespace-pre-wrap break-words border-l-2 border-[var(--line)] pl-2 text-[13px] text-muted">
                      {b.guidance}
                    </blockquote>
                  )}
                  <p className="text-[12px] text-faint">
                    {b.guidance && `${t("proof.sentBackWords", { name: b.name })} `}
                    <Link to="/settings/workflows/runs/$runId" params={{ runId: b.runId }} className="underline">
                      {t("proof.sentBackSee", { name: b.name })}
                    </Link>
                  </p>
                </div>
              ))}
            {p.kind === "check" && p.output && (
              <details className="mt-1">
                <summary className="cursor-pointer text-[13px] text-muted">
                  {t(!p.github ? "proof.checkOutput" : p.passed === false ? "proof.githubFailedChecks" : "proof.githubWaitingChecks")}
                </summary>
                <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--line)] p-2 text-[12px]">{p.output}</pre>
              </details>
            )}
          </li>
        ))}
        {published.map((p, i) => (
          <li key={`p${i}`} className="py-2">
            <p className="break-words text-[14px] font-medium">
              {t("proof.published", { sha: p.sha.slice(0, 7), branch: p.branch, repository: p.repository })}
            </p>
            <p className="text-[13px] text-muted">
              {p.imported
                ? t("proof.publishedImported")
                : t(p.confirmed ? "proof.publishedConfirmed" : "proof.publishedUnconfirmed", { when: format.dateTimeSeconds(p.at) })}
            </p>
          </li>
        ))}
        {claims.map((p, i) => (
          <li key={`a${i}`} className="py-2 text-muted">
            <p className="whitespace-pre-wrap break-words text-[14px]">{t("proof.claim", { text: p.text })}</p>
          </li>
        ))}
      </ul>
      {claims.length > 0 && <p className="mt-1 text-[13px] text-muted">{t("proof.claimHint")}</p>}
    </section>
  );
}

/** A list's word for a Job's proof (`proofWord`), after its other marks; while its agent corrects a failed check, which try. */
export function ProofWord({
  word,
  correcting,
  className,
}: {
  word: "checked" | "notChecked" | "checking" | null | undefined;
  correcting?: Correcting;
  className: string;
}) {
  const { t } = useTranslation("runs");
  const key = { checked: "proof.checked", notChecked: "proof.notChecked", checking: "proof.checkingWord" } as const;
  if (correcting) return <span className={className}>· {t("proof.correcting", { n: correcting.try, of: correcting.of })}</span>;
  return word ? <span className={className}>· {t(key[word])}</span> : null;
}
