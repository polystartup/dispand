import { useAuiState, type ToolCallMessagePartComponent } from "@assistant-ui/react";
import type { SetupRef } from "@dispand/domain/messages/record-result.ts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { AddRunner } from "../settings/AddRunner.tsx";
import { CatalogSettings } from "../settings/CatalogSettings.tsx";
import { CloudConnect } from "../settings/CloudConnect.tsx";
import { HarnessSheet } from "../settings/HarnessSheet.tsx";
import { PluginSetupSheet } from "../settings/PluginSetupSheet.tsx";
import { ToolSignIn } from "../settings/ToolSignIn.tsx";
import { errorMessage } from "../settings/ToolSheet.tsx";
import { useConversationPerson } from "./reader.ts";

// A conversation's setup card: what its applied proposals made that can't run yet, read from the
// server (`tools.setupReadiness`), so it says the same whatever the agent wrote. Each step has its
// action in place: a model's key (the first-run page's), a runner (the in-app Add Runner flow, then
// its CLI), a draft's setup, a sign-in that comes back to this conversation, or a tool's settings,
// which go straight to the tool. Showing it runs nothing.

type Step = Awaited<ReturnType<typeof api.tools.setupReadiness>>["steps"][number];

export const SetupPart: ToolCallMessagePartComponent<Record<string, never>, SetupRef> = ({ result }) => {
  const { t } = useTranslation("chat");
  const runId = result?.runId ?? "";
  // A row added or a turn ended: a later proposal may have changed what the setup needs, so it is read again.
  const changed = useAuiState((s) => `${s.thread.messages.length}:${s.thread.isRunning}`);
  // While an agent waits for a model or a runner, read again now and then: either may connect outside this card.
  const setup = useQuery({
    ...orpc.tools.setupReadiness.queryOptions({ input: { runId } }),
    enabled: !!result,
    refetchInterval: (q) => (q.state.data?.steps.some((s) => ["harness", "runner", "set-up"].includes(s.kind)) ? 10_000 : false),
  });
  const { refetch } = setup;
  // What someone else clears here is cleared for everyone, but only its person's steps wake the conversation's agent.
  const mine = useConversationPerson() === undefined;
  const wakes = mine ? runId : undefined;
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
      {/* A later read that failed keeps the card as last read: a form in it keeps what was typed. */}
      {setup.isError && !data ? (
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
            "tool" in step ? (
              <UnmadeStep key={`item-${i}`} step={step} mine={mine} />
            ) : (
              // An agent's row keeps its key as its step changes (runner, then set-up), so an open flow stays open.
              <div key={"toolId" in step ? `${step.kind}:${step.toolId}` : `agent:${step.name}`} className="border-t border-line pt-3">
                {"toolId" in step ? (
                  <ToolStep step={step} runId={wakes} />
                ) : (
                  // One model unblocks every draft waiting for one: its key step shows once.
                  <AgentStep step={step} runId={wakes} keyStep={step === data.steps.find((s) => s.kind === "harness")} onDone={() => void refetch()} />
                )}
              </div>
            ),
          )}
          {mine && data.waiting > 0 && <p className="text-muted">{t("setup.waiting", { count: data.waiting })}</p>}
        </>
      )}
    </section>
  );
};

/** An item of an applied proposal that wasn't made: the agent proposes it again, so the step says what and why. */
function UnmadeStep({ step, mine }: { step: Extract<Step, { tool: string }>; mine: boolean }) {
  const { t } = useTranslation(["chat", "questions"]);
  const what = t(`questions:proposal.titles.${step.tool}`, { defaultValue: step.tool });
  return (
    <div className="border-t border-line pt-3">
      <p className="break-words font-medium">{step.name ? t("setup.itemNamed", { what, name: step.name }) : what}</p>
      {mine && <p className="text-muted">{t(step.kind === "item-refused" ? "setup.itemRefused" : "setup.itemNotMade")}</p>}
    </div>
  );
}

/** Whether the person manages the workspace: only a manager connects a model or a runner, or sets a tool or a draft up. */
function useManages() {
  const { current } = useWorkspaces();
  return current?.role === "owner" || current?.role === "manager";
}

/**
 * An agent's step: a model to connect, a runner to connect (then its CLI), or a draft to set up, each
 * a manager's; anyone else reads that a manager finishes it. A draft may wait for later: its row then
 * says so (this card only: the draft stays a step).
 */
function AgentStep({
  step,
  runId,
  keyStep,
  onDone,
}: {
  runId: string | undefined;
  step: Extract<Step, { kind: "harness" | "runner" | "set-up" }>;
  keyStep: boolean;
  onDone: () => void;
}) {
  const { t } = useTranslation("chat");
  const manages = useManages();
  const [open, setOpen] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [later, setLater] = useState(false);
  const text =
    step.kind === "harness"
      ? t("setup.harness", { agent: step.name })
      : step.kind === "set-up"
        ? t("setup.setUp", { agent: step.name })
        : later
          ? t("setup.runnerLater", { agent: step.name })
          : t(step.draft ? "setup.runner" : "setup.runnerAway", { agent: step.name });
  if (!manages)
    return (
      <p>
        {text} {t("setup.managerFinishes")}
      </p>
    );
  // Open until the manager closes it, whatever the step reads meanwhile (its harness's plugin review included).
  if (connecting)
    return (
      <div className="space-y-3">
        <p>{text}</p>
        <RunnerConnect
          runId={runId}
          onClose={() => {
            setConnecting(false);
            onDone();
          }}
        />
      </div>
    );
  if (step.kind === "harness")
    return keyStep ? (
      <div className="space-y-3">
        <p>{text}</p>
        <CloudConnect runId={runId} onConnected={async () => onDone()} />
        <p className="text-muted">{t("setup.secret")}</p>
      </div>
    ) : (
      <p>{text}</p>
    );
  if (step.kind === "set-up")
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1">{text}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
          {t("setup.setUpAction")}
        </Button>
        {open && (
          <DraftSetup
            pluginId={step.pluginId}
            runId={runId}
            onClose={() => {
              setOpen(false);
              onDone();
            }}
          />
        )}
      </div>
    );
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p className="min-w-0 flex-1">{text}</p>
      {/* A made agent's own runner reconnects on its machine: a new one wouldn't move it. */}
      {step.draft && (
        <Button type="button" size="sm" variant="outline" onClick={() => setConnecting(true)}>
          {t("setup.connectRunner")}
        </Button>
      )}
      {step.draft && !later && (
        <Button type="button" size="sm" variant="ghost" onClick={() => setLater(true)}>
          {t("setup.later")}
        </Button>
      )}
    </div>
  );
}

/**
 * The in-app Add Runner flow in place, then the CLI harness on that runner (the harness sheet, on the
 * runner just connected). A runner already connected skips to its CLI.
 */
function RunnerConnect({ runId, onClose }: { runId: string | undefined; onClose: () => void }) {
  const runners = useQuery({ ...orpc.runners.list.queryOptions(), refetchInterval: 5000 });
  const [connected, setConnected] = useState<string | null>(null);
  if (!runners.data) return null;
  const runnerId = connected ?? runners.data.find((r) => r.status === "online")?.id;
  if (!runnerId) return <AddRunner onCancel={onClose} onConnected={setConnected} />;
  return <HarnessSheet type="cli" runners={runners.data} runnerId={runnerId} runId={runId} onClose={onClose} onSaved={onClose} />;
}

/** The draft's plugin's Set up, as its row in Settings › Plugins opens it. */
function DraftSetup({ pluginId, runId, onClose }: { pluginId: string; runId: string | undefined; onClose: () => void }) {
  const plugins = useQuery(orpc.plugins.list.queryOptions());
  const plugin = plugins.data?.find((p) => p.id === pluginId);
  return plugin ? <PluginSetupSheet plugin={plugin} runId={runId} onClose={onClose} /> : null;
}

/** A tool's step and its action: a sign-in for any member, settings for a manager (the line saying so for anyone else). */
function ToolStep({ step, runId }: { step: Extract<Step, { toolId: string }>; runId: string | undefined }) {
  const { t } = useTranslation(["chat", "tools"]);
  const read = useQuery(orpc.tools.get.queryOptions({ input: { id: step.toolId } }));
  const manages = useManages();
  const authorize = useMutation(orpc.tools.authorize.mutationOptions());
  const [askClient, setAskClient] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** The page leaves for the server's sign-in, which comes back to this conversation. */
  async function connect(client?: { clientId: string; clientSecret?: string } | null) {
    setError(null);
    try {
      const { url } = await authorize.mutateAsync({
        id: step.toolId,
        ...(runId ? { runId } : {}),
        ...(client !== undefined ? { client, reviewed: read.data?.reviewed } : {}),
      });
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
    <>
      {step.kind === "tool-sign-in" ? (
        <ToolSignIn
          key={tool.reviewed}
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
    </>
  );
}
