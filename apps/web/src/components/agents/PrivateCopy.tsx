import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SaveButton } from "@/components/ui/save";
import { orpc } from "../../lib/api.ts";
import { useCan } from "../../lib/can.ts";
import { FormField } from "../settings/parts.tsx";

const MAX_NAME = 100;

/** "Make a private copy" of an agent, any but Stem: a new agent of the person's, whose name they may change first, and what of this one won't come along. Made from what is saved: not while its form has changes that aren't (`unsaved`). */
export function PrivateCopy({ agent, unsaved = false }: { agent: { id: string; name: string; builtIn?: string }; unsaved?: boolean }) {
  const { t } = useTranslation("agents");
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const title = useRef<HTMLHeadingElement>(null);
  const nameId = useId();
  const hintId = useId();
  const navigate = useNavigate();
  const make = useMutation(orpc.agents.privateCopy.mutationOptions());
  // Its native plugins stay behind, unless a manager, who grants them, makes the copy.
  // A copy keeps native plugins only for who installs plugins (`copyAgent`).
  const dropsNative = !useCan("plugins");
  const native = useQuery({ ...orpc.agents.nativePlugins.queryOptions({ input: { agentId: agent.id } }), enabled: open && dropsNative });
  const limits = useQuery({ ...orpc.spending.agent.queryOptions({ input: { agentId: agent.id } }), enabled: open });
  if (agent.builtIn === "assistant") return null;
  const onOpenChange = (next: boolean) => {
    if (make.isPending) return;
    // The longest name still says that it is a copy; never cut through a surrogate pair.
    const cut = agent.name.slice(0, MAX_NAME - t("copy.name", { name: "" }).length).replace(/[\uD800-\uDBFF]$/, "");
    if (next) setName(t("copy.name", { name: cut }));
    make.reset();
    setOpen(next);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <div className="flex flex-wrap items-center gap-2">
        {unsaved && (
          <p id={hintId} className="text-[13px] text-muted">
            {t("copy.saveFirst")}
          </p>
        )}
        <DialogTrigger asChild>
          <Button type="button" variant="outline" disabled={unsaved} aria-describedby={unsaved ? hintId : undefined}>
            {t("copy.action")}
          </Button>
        </DialogTrigger>
      </div>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          title.current?.focus();
        }}
      >
        <DialogTitle ref={title} tabIndex={-1} className="wrap-anywhere outline-none">
          {t("copy.title", { agent: agent.name })}
        </DialogTitle>
        <DialogDescription>{t("copy.text")}</DialogDescription>
        <p className="text-[14px] text-muted">
          {t("copy.leaves")}
          {(native.isError || !!native.data?.length) && ` ${t("copy.leavesNative")}`}
        </p>
        {(limits.isError || !!limits.data?.budget || limits.data?.jobLimit.cents != null) && <p className="text-[14px] text-muted">{t("copy.leavesLimits")}</p>}
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            make.mutate({ id: agent.id, name }, { onSuccess: ({ id }) => (setOpen(false), void navigate({ to: "/settings/agents/$id", params: { id } })) });
          }}
        >
          <FormField label={t("copy.nameLabel")} htmlFor={nameId}>
            <Input id={nameId} value={name} onChange={(e) => setName(e.target.value)} maxLength={MAX_NAME} required />
          </FormField>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" disabled={make.isPending} onClick={() => onOpenChange(false)}>
              {t("copy.cancel")}
            </Button>
            <SaveButton mutation={make} disabled={!name.trim() || native.isFetching || limits.isFetching} errorText={t("copy.failed")}>
              {t("copy.confirm")}
            </SaveButton>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
