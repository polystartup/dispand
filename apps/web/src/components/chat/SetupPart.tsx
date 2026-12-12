import { useAuiState, type ToolCallMessagePartComponent } from "@assistant-ui/react";
import type { SetupRef } from "@dispand/domain/messages/record-result.ts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { CatalogSettings } from "../settings/CatalogSettings.tsx";
import { ToolSignIn } from "../settings/ToolSignIn.tsx";
import { errorMessage } from "../settings/ToolSheet.tsx";

// A conversation's setup card: what its applied proposals made that can't run yet, read from the
// server (`tools.setupReadiness`), so it says the same whatever the agent wrote. Each step has its
// action in place: a sign-in that comes back to this conversation, or a tool's settings, which go
// straight to the tool. Showing it runs nothing.

type Step = { kind: "tool-sign-in" | "tool-settings"; toolId: string; name: string };
type Unmade = { kind: "item-refused" | "item-not-made"; tool: string; name: string | null };

export const SetupPart: ToolCallMessagePartComponent<Record<string, never>, SetupRef> = ({ result }) => {
  const { t } = useTranslation("chat");
  const runId = result?.runId ?? "";
  // A row added or a turn ended: a later proposal may have changed what the setup needs, so it is read again.
  const changed = useAuiState((s) => `${s.thread.messages.length}:${s.thread.isRunning}`);
  const setup = useQuery({ ...orpc.tools.setupReadiness.queryOptions({ input: { runId } }), enabled: !!result });
  const { refetch } = setup;
  const seen = useRef(changed);
  useEffect(() => {
    if (seen.current === changed) return;
    seen.current = changed;
    void refetch();
  }, [changed, refetch]);
  if (!result) return null;
  const data = setup.data;
  const left = data ? data.steps.length + data.waiting : 0;
  return (
    <section aria-label={t("setup.label")} className="flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-surface p-3 text-[13px]">
      {setup.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          <p className="text-danger">{t("setup.failed")}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void setup.refetch()}>
            {t("setup.retry")}
          </Button>
        </div>
      ) : !data ? (
        <p role="status" className="text-muted">
          {t("setup.loading")}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <div className="min-w-0 flex-1">
              <p className="break-words text-[15px] font-medium">{data.title ?? t("setup.untitled")}</p>
              {/* Made with its first state, so only a change is announced. */}
              <p role="status" className="text-muted">
                {data.ready ? t("setup.ready") : t("setup.steps", { count: left })}
              </p>
            </div>
            <span className={`rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium ${data.ready ? "text-success" : "text-muted"}`}>
              {data.ready ? t("setup.badgeReady") : t("setup.badgeNotReady")}
            </span>
          </div>
          {data.steps.map((step, i) =>
            "toolId" in step ? <SetupStep key={step.toolId} step={step} runId={runId} /> : <UnmadeStep key={`item-${i}`} step={step} />,
          )}
          {data.waiting > 0 && <p className="text-muted">{t("setup.waiting", { count: data.waiting })}</p>}
        </>
      )}
    </section>
  );
};

/** An item of an applied proposal that wasn't made: the agent proposes it again, so the step says what and why. */
function UnmadeStep({ step }: { step: Unmade }) {
  const { t } = useTranslation(["chat", "questions"]);
  const what = t(`questions:proposal.titles.${step.tool}`, { defaultValue: step.tool });
  return (
    <div className="border-t border-line pt-3">
      <p className="break-words font-medium">{step.name ? t("setup.itemNamed", { what, name: step.name }) : what}</p>
      <p className="text-muted">{t(step.kind === "item-refused" ? "setup.itemRefused" : "setup.itemNotMade")}</p>
    </div>
  );
}

/** One step and its action: a sign-in for any member, settings for a manager (the line saying so for anyone else). */
function SetupStep({ step, runId }: { step: Step; runId: string }) {
  const { t } = useTranslation(["chat", "tools"]);
  const read = useQuery(orpc.tools.get.queryOptions({ input: { id: step.toolId } }));
  const { current } = useWorkspaces();
  const manages = current?.role === "owner" || current?.role === "manager";
  const authorize = useMutation(orpc.tools.authorize.mutationOptions());
  const [askClient, setAskClient] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** The page leaves for the server's sign-in, which comes back to this conversation. */
  async function connect(client?: { clientId: string; clientSecret?: string } | null) {
    setError(null);
    try {
      const { url } = await authorize.mutateAsync({ id: step.toolId, runId, ...(client !== undefined ? { client } : {}) });
      window.location.assign(url);
    } catch (e) {
      setError(errorMessage(e, t("tools:sheet.connectFailed")));
      // A server that wants a client id its owner was given: its fields open, for a manager only.
      if (manages && ["tools.fail.needsClient", "tools.fail.otherAuthServer"].includes((e as { data?: { key?: string } }).data?.key ?? "")) setAskClient(true);
    }
  }

  const tool = read.data;
  if (!tool) return null;
  return (
    <div className="border-t border-line pt-3">
      {step.kind === "tool-sign-in" ? (
        <ToolSignIn
          name={step.name}
          status={tool.oauthStatus ?? "authorize"}
          clientId={tool.enteredClientId}
          busy={authorize.isPending}
          askClient={askClient}
          onConnect={(client) => void connect(client)}
        />
      ) : manages && tool.catalogId ? (
        <>
          <CatalogSettings tool={tool} title={t("setup.settings", { tool: step.name })} runId={runId} onSaved={() => {}} />
          <p className="mt-2 text-muted">{t("setup.secret")}</p>
        </>
      ) : manages ? (
        // A server with no declared fields (a plugin's): its headers are entered on its page.
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1">{t("setup.settings", { tool: step.name })}</p>
          <Button asChild size="sm" variant="outline">
            <Link to="/settings/tools" search={{ tool: tool.id }}>
              {t("setup.openTool")}
            </Link>
          </Button>
        </div>
      ) : (
        <p>{t("setup.manager", { tool: step.name })}</p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
