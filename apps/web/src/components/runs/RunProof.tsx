import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import type { RunSnapshot } from "../../lib/run-state.ts";

type Proof = NonNullable<RunSnapshot["run"]["proof"]>[number];

/**
 * What was checked of a Job's result (`jobs/proof.ts`): Dispand's own checks, passed or not, then what its agent says,
 * as its own words, never as checked. Nothing when it has neither.
 */
export function RunProof({ proof }: { proof: Proof[] | undefined }) {
  const { t } = useTranslation("runs");
  const format = useFormat();
  const hasWrote = !!proof?.some((p) => p.kind === "wrote");
  const tables = useQuery({ ...orpc.tables.list.queryOptions(), enabled: hasWrote });
  if (!proof?.length) return null;
  const tableName = (id: string) => tables.data?.find((x) => x.id === id)?.name ?? t("proof.aTable");
  const checks = proof.filter((p) => p.kind !== "claim");
  const claims = proof.filter((p) => p.kind === "claim");
  const line = (p: Exclude<Proof, { kind: "claim" }>) =>
    p.kind === "wrote"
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
            <p className={`break-words text-[14px] font-medium ${p.passed ? "" : "text-danger"}`}>{line(p)}</p>
            <p className="text-[13px] text-muted">{t("proof.byDispand", { when: format.dateTimeSeconds(p.at) })}</p>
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

/** A list's word for a Job's proof (`proofWord`), after its other marks. */
export function ProofWord({ word, className }: { word: "checked" | "notChecked" | null | undefined; className: string }) {
  const { t } = useTranslation("runs");
  return word ? <span className={className}>· {t(word === "checked" ? "proof.checked" : "proof.notChecked")}</span> : null;
}
