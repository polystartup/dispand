import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FormField } from "./parts.tsx";

export type OAuthStatus = "authorize" | "connected" | "reauthorize";

type Props = {
  status: OAuthStatus;
  /** The client id the owner entered, if any (its secret is never shown). */
  clientId: string | null;
  busy?: boolean;
  /** The install provides a client for this sign-in, used unless the owner enters one: it says so, and how to use their own. */
  providedClient?: boolean;
  /** The tool's catalog entry: its provided client's hint names its provider. */
  catalogId?: string | null;
  /** The last Connect failed for want of a client id: its fields are shown. */
  askClient?: boolean;
  /** Starts the sign-in, with the client the owner entered (or `null` to remove it); the page then leaves for the server's. */
  onConnect: (client?: { clientId: string; clientSecret?: string } | null) => void;
  /** The tool's name, for a sign-in shown outside its page (a setup card): its heading and action name it, and the client fields open only when the server asks. */
  name?: string;
  /** When it was last signed in, and by whom while they are still in the workspace. */
  signedIn?: { at: Date; by: string | null } | null;
};

// Each status's text and action: `tools:signIn.<status>.text` and `.action`.
const tones: Record<OAuthStatus, string> = { authorize: "text-muted", connected: "text-muted", reauthorize: "text-danger" };

/**
 * An OAuth tool's sign-in: where it stands, Connect or Re-authorize, and the client id and secret
 * an authorization server gave the owner, for one that supports neither metadata documents nor
 * registration.
 */
export function ToolSignIn({ status, clientId, busy, providedClient, catalogId, askClient, onConnect, name, signedIn }: Props) {
  const { t } = useTranslation("tools");
  const format = useFormat();
  // Several sign-ins may share a page (a setup card's rows): each its own ids.
  const id_ = useId();
  const [unfolded, setOpen] = useState(clientId !== null);
  const open = unfolded || askClient === true;
  const [id, setId] = useState(clientId ?? "");
  const [secret, setSecret] = useState("");
  const tone = tones[status];

  function connect() {
    const entered = id.trim();
    if (!open) return onConnect();
    if (!entered) return onConnect(clientId === null ? undefined : null);
    // The same id with no new secret keeps the one stored.
    if (entered === clientId && !secret.trim()) return onConnect();
    onConnect({ clientId: entered, ...(secret.trim() ? { clientSecret: secret.trim() } : {}) });
  }

  return (
    <section aria-labelledby={`${id_}-title`} className="space-y-3">
      <h2 id={`${id_}-title`} className="text-[15px] font-medium">
        {name === undefined ? t("signIn.title") : t("signIn.needed", { tool: name })}
      </h2>
      {(name === undefined || status === "reauthorize") && (
        <p role="status" className={`text-[13px] ${tone}`}>
          {t(`signIn.${status}.text`)}
        </p>
      )}
      {signedIn && name === undefined && (
        <p className="text-[13px] text-muted">
          {t(signedIn.by ? "signIn.signedInBy" : "signIn.signedInAt", { name: signedIn.by, when: format.dateTime(signedIn.at) })}
        </p>
      )}
      {providedClient && name === undefined && !open && (
        <p className="text-[13px] text-muted">
          {t(catalogId === "microsoft-mail" || catalogId === "microsoft-calendar" ? "signIn.providedMicrosoft" : "signIn.providedClient")}
        </p>
      )}
      {open ? (
        <div className="space-y-3">
          <FormField label={t("signIn.clientId")} htmlFor={`${id_}-client-id`} hint={t("signIn.clientIdHint")}>
            <Input id={`${id_}-client-id`} disabled={busy} value={id} onChange={(e) => setId(e.target.value)} maxLength={500} autoComplete="off" />
          </FormField>
          <FormField label={t("signIn.clientSecret")} htmlFor={`${id_}-client-secret`} hint={clientId ? t("signIn.secretSet") : t("signIn.secretHint")}>
            <Input
              id={`${id_}-client-secret`}
              disabled={busy}
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              maxLength={2000}
              autoComplete="off"
            />
          </FormField>
        </div>
      ) : (
        name === undefined && (
          <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(true)}>
            {t("signIn.enterClient")}
          </Button>
        )
      )}
      <Button type="button" disabled={busy} onClick={connect}>
        {name === undefined ? t(`signIn.${status}.action`) : t("signIn.signInTo", { tool: name })}
      </Button>
    </section>
  );
}
