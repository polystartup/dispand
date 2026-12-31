import { storedText } from "@dispand/domain/messages/index.ts";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";

/** Whether a stored failure says the work's person can't use one of its tool accounts. */
const closedAccount = (stored: string | null | undefined): boolean => {
  if (!stored) return false;
  const said = storedText(stored);
  return "key" in said && said.key === "tools.call.closedAccount";
};

/**
 * Under a failure (`failure`, as stored) that says the work's person can't use one of its tool accounts: whom to ask for it,
 * read from the server at each look; shown only to who manages the agent or trigger (anyone else is answered nothing), the
 * account named only when they can use it. Any other failure shows nothing.
 */
export function AskForAccount({
  failure,
  toolId,
  item,
}: {
  failure: string | null | undefined;
  toolId: string;
  item: { kind: "agent" | "trigger"; id: string };
}) {
  const { t } = useTranslation("access");
  const format = useFormat();
  const asked = useQuery({ ...orpc.tools.askFor.queryOptions({ input: { toolId, item } }), retry: false, enabled: closedAccount(failure) });
  if (!closedAccount(failure) || !asked.data?.people.length) return null;
  const people = format.list(asked.data.people.map((p) => p.name));
  return (
    <p className="text-[13px] text-muted">
      {asked.data.account ? t("askFor.named", { people, account: asked.data.account }) : t("askFor.restricted", { people })}
    </p>
  );
}
