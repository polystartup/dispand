import type { ConnectView, PressResult } from "@dispand/domain";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AuthCard, FormError } from "../../components/auth/AuthCard.tsx";
import { SignInForm } from "../../components/auth/SignInForm.tsx";
import { useHydratedMark } from "../../lib/hydrated-mark.ts";
import { isReader } from "../../lib/roles.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";

// The consent page an AI host's authorize leads to (`/connect/authorize`). What it shows and the
// press are the pending request's own calls (`/connect/request/<handle>`): the handle names a
// request this browser holds, so the page shows nothing to another one. The press is a fetch, as
// the page's CSP posts no form elsewhere, and the browser follows the URL it answers.

const request = (handle: string) => `/connect/request/${encodeURIComponent(handle)}`;

export function ConnectPage({ handle }: Readonly<{ handle: string }>) {
  useHydratedMark();
  const { t } = useTranslation("auth");
  const view = useQuery({
    queryKey: ["connect", handle],
    queryFn: async () => (await (await fetch(request(handle), { credentials: "same-origin" })).json()) as ConnectView,
    retry: false,
    gcTime: 0,
  });
  const router = useRouter();
  const data = view.data;
  useEffect(() => {
    if (data?.state === "refused") window.location.assign(data.url);
  }, [data]);

  if (!data || data.state === "refused") return null;
  if (data.state === "signIn") {
    return (
      <AuthCard title={t("connect.signInTitle", { client: data.client })} subtitle={t("connect.signInSubtitle")}>
        <SignInForm
          returnTo={`/connect/${handle}`}
          onSuccess={async () => {
            // The workspaces the root holds were read signed out.
            await router.invalidate();
            await view.refetch();
          }}
        />
      </AuthCard>
    );
  }
  if (data.state === "ready") return <Consent handle={handle} view={data} onLost={() => void view.refetch()} />;
  return (
    <AuthCard title="Dispand" subtitle="">
      <p role="status">{data.state === "lost" ? t("connect.lost") : t("connect.broken", { client: data.client })}</p>
    </AuthCard>
  );
}

const field = "min-h-11 w-full rounded-xl border border-input bg-bg px-3.5 py-2.5 text-[15px] transition focus:border-accent";
/** Who runs a client Dispand knows: what it reads goes there. */
const VENDORS: Record<string, string> = { Claude: "Anthropic", "Claude Code": "Anthropic" };

function Consent({ handle, view, onLost }: Readonly<{ handle: string; view: Extract<ConnectView, { state: "ready" }>; onLost: () => void }>) {
  const { t, i18n } = useTranslation(["auth", "messages"]);
  const { client } = view;
  const [workspaceId, setWorkspaceId] = useState(view.workspaces[0]?.workspaceId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const place = view.workspaces.find((w) => w.workspaceId === workspaceId);
  // The server lists no workspace for a Read-only person: this page says why, rather than "ask to be invited".
  const { workspaces } = useWorkspaces();
  const readOnly = view.workspaces.length === 0 && workspaces.some((w) => isReader(w.role));

  async function press(body: { workspaceId: string } | { cancel: true }) {
    setBusy(true);
    setError(null);
    try {
      const answer = (await (
        await fetch(request(handle), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          credentials: "same-origin",
        })
      ).json()) as PressResult;
      if ("url" in answer) return window.location.assign(answer.url);
      // The request is gone, used, or its session ended: the page says where it stands now.
      if (answer.refused === "lost" || answer.refused === "used" || answer.refused === "signIn" || answer.refused === "broken") return onLost();
      setError(answer.refused === "held" ? t("messages:workspace.held", { workspace: place?.name }) : t("connect.failed"));
    } catch {
      setError(t("connect.failed"));
    }
    setBusy(false);
  }

  // A client Dispand doesn't know is named by its host; the name it gives itself is only quoted.
  const unknownNamed = !view.known && view.calls;
  const who = unknownNamed
    ? t("connect.whoOther", { client, name: view.calls, redirectHost: view.redirectHost })
    : t("connect.who", { client, redirectHost: view.redirectHost });
  const vendor = VENDORS[client] ?? t("connect.vendorOther", { host: client });
  const noModel = !!place && !place.hasModel;
  const managers = new Intl.ListFormat(i18n.language).format(place?.managers ?? []);

  return (
    <AuthCard title={t("connect.title", { client })} subtitle={who}>
      <form
        className="space-y-4 text-[15px]"
        onSubmit={(e) => {
          e.preventDefault();
          void press({ workspaceId });
        }}
      >
        <p className="font-medium">{t("connect.onlyYou", { client })}</p>
        {view.loopback && <p className="text-sm text-muted">{t("connect.loopback", { client })}</p>}
        {view.workspaces.length === 0 ? (
          <p role="status">{readOnly ? t("connect.readOnly") : t("connect.noWorkspace", { client })}</p>
        ) : (
          <label className="block">
            <span className="mb-1.5 block text-[13px] font-medium text-muted">{t("connect.workspace")}</span>
            {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the picker is the page's one choice, so focus starts on it */}
            <select className={field} value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)} autoFocus>
              {view.workspaces.map((w) => (
                <option key={w.workspaceId} value={w.workspaceId}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {noModel && <p role="status">{place.manages ? t("connect.noModelManager") : t("connect.noModelMember", { managers })}</p>}
        <p className="text-sm text-muted">{t("connect.can", { client })}</p>
        <p className="text-sm text-muted">{t("connect.vendor", { client, vendor })}</p>
        <p className="text-sm text-muted">{t("connect.press", { client })}</p>
        {client === "Claude" && <p className="text-sm font-medium">{t("connect.channel")}</p>}
        <FormError message={error} />
        <div className="flex gap-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => void press({ cancel: true })}
            className="min-h-11 flex-1 rounded-xl border border-input py-2.5 font-medium transition hover:bg-bg disabled:opacity-60"
          >
            {t("connect.cancel")}
          </button>
          <button
            type="submit"
            disabled={busy || !place || noModel}
            className="min-h-11 flex-1 rounded-xl bg-accent py-2.5 font-medium text-accent-foreground transition hover:brightness-110 disabled:opacity-60"
          >
            {t("connect.connect")}
          </button>
        </div>
        <p className="text-center text-sm text-muted">{t("connect.footer")}</p>
      </form>
    </AuthCard>
  );
}
