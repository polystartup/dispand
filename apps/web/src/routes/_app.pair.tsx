import { openToAll } from "@dispand/domain/access/settings";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SaveButton } from "@/components/ui/save";
import { PageHeader } from "../components/Placeholder.tsx";
import { type HeldAccess, HeldAccessChoice } from "../components/settings/HeldAccess.tsx";
import { Check, FormField, Section } from "../components/settings/parts.tsx";
import { orpc } from "../lib/api.ts";
import { useWorkspaces } from "../lib/workspace.tsx";
import { useCan } from "../lib/can.ts";

export const Route = createFileRoute("/_app/pair")({
  component: Pair,
  validateSearch: z.object({ code: z.string().max(32).optional() }),
});

/**
 * Approves a machine's pairing request, found by the code it shows (`?code=`, or typed here): the
 * machine as it describes itself and the address Dispand saw, then Approve (a runner of the current
 * workspace) or Refuse. Never approves on load. Anyone who works in the workspace approves one, Private to them; who manages
 * runners may give it to the workspace instead, and alone refuses a request.
 */
function Pair() {
  const { t } = useTranslation("harnesses");
  const { code } = Route.useSearch();
  const navigate = Route.useNavigate();
  const { current } = useWorkspaces();
  const [typed, setTyped] = useState("");
  const adds = !!current && current.role !== "reader";

  let body: ReactNode;
  if (!adds)
    body = (
      <p role="alert" className="text-[14px] text-muted">
        {t("pairing.readOnly", { workspace: current?.name })}
      </p>
    );
  else if (code) body = <Request key={code} code={code} />;
  else
    body = (
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void navigate({ search: (prev) => ({ ...prev, code: typed.trim() }) });
        }}
      >
        <FormField label={t("pairing.code")} htmlFor="pairing-code" hint={t("pairing.codeHint")}>
          <Input id="pairing-code" value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={32} autoComplete="off" required />
        </FormField>
        <Button type="submit" disabled={!typed.trim()}>
          {t("pairing.continue")}
        </Button>
      </form>
    );

  return (
    <div className="max-w-xl space-y-6">
      <PageHeader title={t("pairing.title")} subtitle={adds ? t("pairing.subtitle", { workspace: current?.name }) : undefined} />
      {body}
    </div>
  );
}

function Request({ code }: Readonly<{ code: string }>) {
  const { t } = useTranslation(["harnesses", "common"]);
  const request = useQuery({ ...orpc.runners.pairing.queryOptions({ input: { code } }), retry: false });
  const [name, setName] = useState<string | null>(null);
  const [enroll, setEnroll] = useState(false);
  const shares = useCan("runners");
  const { current } = useWorkspaces();
  const [access, setAccess] = useState<HeldAccess>(shares ? "workspace" : "private");
  const [refused, setRefused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const approve = useMutation(orpc.runners.approvePairing.mutationOptions());
  const refuse = useMutation(orpc.runners.refusePairing.mutationOptions());

  if (refused)
    return (
      <p role="status" className="text-[14px]">
        {t("pairing.refused")}
      </p>
    );
  if (request.isPending) return <p className="text-[14px] text-faint">{t("common:loading")}</p>;
  if (!request.data)
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("pairing.notFound")}
      </p>
    );
  const { machine, address, runnerId } = request.data;
  const approved = approve.data?.runnerId ?? runnerId;
  const runnerName = name ?? machine.name;

  async function submit(action: "approve" | "refuse") {
    setError(null);
    try {
      if (action === "approve") await approve.mutateAsync({ code, name: runnerName, enroll, access: shares ? access : "private" });
      else {
        await refuse.mutateAsync({ code });
        setRefused(true);
      }
    } catch {
      setError(t(action === "approve" ? "pairing.approveFailed" : "pairing.refuseFailed"));
    }
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <p className="font-mono text-[22px] tracking-wider">{code.toUpperCase()}</p>
        <p className="text-[14px] text-muted">{t("pairing.checkCode")}</p>
      </div>
      <Section id="pairing-machine" title={t("pairing.machine")}>
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-[14px]">
          <dt className="text-muted">{t("pairing.machineName")}</dt>
          <dd className="[overflow-wrap:anywhere]">{machine.name}</dd>
          <dt className="text-muted">{t("pairing.system")}</dt>
          <dd>
            {machine.os} ({machine.arch})
          </dd>
          <dt className="text-muted">{t("pairing.version")}</dt>
          <dd>{machine.version}</dd>
          <dt className="text-muted">{t("pairing.address")}</dt>
          <dd>{address ?? t("pairing.noAddress")}</dd>
        </dl>
        <p className="text-[13px] text-muted">{t("pairing.trust")}</p>
      </Section>
      {approved ? (
        <Approved runnerId={approved} />
      ) : (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit("approve");
          }}
        >
          <FormField label={t("addRunner.name")} htmlFor="runner-name" hint={t("addRunner.nameHint")}>
            <Input id="runner-name" value={runnerName} onChange={(e) => setName(e.target.value)} maxLength={100} required />
          </FormField>
          <HeldAccessChoice kind="runner" value={access} onChange={setAccess} shares={shares} workspace={current?.name ?? ""} />
          <Check checked={enroll} onChange={() => setEnroll(!enroll)} label={t("pairing.enroll")} detail={t("pairing.enrollDetail")} />
          <p className="text-[13px] text-muted">{t(shares && openToAll({ access }) ? "pairing.onlyYoursShared" : "pairing.onlyYours")}</p>
          <p className="text-[13px] text-muted">{t("heldAccess.holds")}</p>
          {error && (
            <p role="alert" className="text-[13px] text-danger">
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <SaveButton pending={approve.isPending} disabled={!runnerName.trim() || refuse.isPending}>
              {t("pairing.approve")}
            </SaveButton>
            {shares && (
              <Button type="button" variant="ghost" disabled={approve.isPending || refuse.isPending} onClick={() => void submit("refuse")}>
                {t("pairing.refuse")}
              </Button>
            )}
          </div>
        </form>
      )}
    </div>
  );
}

/** Waits for the approved runner to come online (polling `runners.list` every 2 s), then links to it; says so when the machine declined it. */
function Approved({ runnerId }: Readonly<{ runnerId: string }>) {
  const { t } = useTranslation("harnesses");
  // A list from before the approval, cached, doesn't hold its runner yet.
  const [since] = useState(Date.now);
  const { data, dataUpdatedAt } = useQuery(orpc.runners.list.queryOptions({ refetchInterval: 2000 }));
  const runner = data?.find((r) => r.id === runnerId);
  // Listed nowhere since the approval: the machine declined it, which revoked the runner.
  if (data && dataUpdatedAt >= since && !runner)
    return (
      <p role="status" className="text-[14px]">
        {t("pairing.discarded")}
      </p>
    );
  if (runner?.status === "online")
    return (
      <div role="status" className="space-y-3">
        <p className="text-[14px]">{t("pairing.online", { name: runner.name })}</p>
        <Button asChild>
          <Link to="/settings/harnesses/runners" search={{ runner: runnerId }}>
            {t("pairing.open")}
          </Link>
        </Button>
      </div>
    );
  return (
    <p role="status" className="flex items-center gap-2 text-[14px] text-muted">
      <Loader2 size={15} className="animate-spin" aria-hidden />
      {t("pairing.connecting")}
    </p>
  );
}
