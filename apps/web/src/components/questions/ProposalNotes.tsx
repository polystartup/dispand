import { visibleDeep } from "@dispand/domain/visible-text";
import { useTranslation } from "react-i18next";
import type { ProposalView } from "./ProposalItems.tsx";

/** The notes of the drafted setup a proposal was made from, before its decision and after it. */
export function ProposalNotes({ proposal }: { proposal: Pick<ProposalView, "id" | "setupNotes"> }) {
  const { t } = useTranslation("questions");
  if (!proposal.setupNotes?.length) return null;
  return (
    <section aria-labelledby={`setup-notes-${proposal.id}`} className="text-sm">
      <h3 id={`setup-notes-${proposal.id}`} className="font-semibold">
        {t("proposal.setupNotes")}
      </h3>
      <ul className="list-disc pl-5 [overflow-wrap:anywhere]">
        {visibleDeep(proposal.setupNotes).map((note, i) => (
          <li key={i}>{note}</li>
        ))}
      </ul>
    </section>
  );
}
