import type { ToolCallMessagePartComponent } from "@assistant-ui/react";
import type { SetupRef } from "@dispand/domain/messages/record-result.ts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { CatalogSettings } from "../settings/CatalogSettings.tsx";
import { ToolSignIn } from "../settings/ToolSignIn.tsx";
import { errorMessage, type Tool } from "../settings/ToolSheet.tsx";

// A conversation's setup card: what its applied proposals made that can't run yet, read from the
// server (`tools.setupReadiness`), so it says the same whatever the agent wrote. Each step has its
// action in place: a sign-in that comes back to this conversation, or a tool's settings, which go
// straight to the tool. Showing it runs nothing.

type Step = { kind: "tool-sign-in" | "tool-settings"; toolId: string; name: string };

export const SetupPart: ToolCallMessagePartComponent<Record<string, never>, SetupRef> = ({ result }) => {
  const { t } = useTranslation("chat");
  const runId = result?.runId ?? "";
  const setup = useQuery({ ...orpc.tools.setupReadiness.queryOptions({ input: { runId } }), enabled: !!result });
  const tools = useQuery({ ...orpc.tools.list.queryOptions(), enabled: !!setup.data?.steps.length });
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
          {data.steps.map((step) => {
            const tool = tools.data?.find((x) => x.id === step.toolId);
            return tool ? <SetupStep key={step.toolId} step={step} tool={tool} runId={runId} /> : null;
          })}
          {data.waiting > 0 && <p className="text-muted">{t("setup.waiting", { count: data.waiting })}</p>}
        </>
      )}
    </section>
  );
};

/** One step and its action: a sign-in for any member, settings for a manager (the line saying so for anyone else). */
function SetupStep({ step, tool, runId }: { step: Step; tool: Tool; runId: string }) {
  const { t } = useTranslation(["chat", "tools"]);
  const { current } = useWorkspaces();
  const manages = current?.role === "owner" || current?.role === "manager";
  const authorize = useMutation(orpc.tools.authorize.mutationOptions());
  const [askClient, setAskClient] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** The page leaves for the server's sign-in, which comes back to this conversation. */
  async function connect(client?: { clientId: string; clientSecret?: string } | null) {
    setError(null);
    try {
      const { url } = await authorize.mutateAsync({ id: tool.id, runId, ...(client !== undefined ? { client } : {}) });
      window.location.assign(url);
    } catch (e) {
      setError(errorMessage(e, t("tools:sheet.connectFailed")));
      // A server that wants a client id its owner was given: its fields open, for a manager only.
      if (manages && ["tools.fail.needsClient", "tools.fail.otherAuthServer"].includes((e as { data?: { key?: string } }).data?.key ?? "")) setAskClient(true);
    }
  }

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
      ) : manages ? (
        <>
          <CatalogSettings tool={tool} title={t("setup.settings", { tool: step.name })} onSaved={() => {}} />
          <p className="mt-2 text-muted">{t("setup.secret")}</p>
        </>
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
