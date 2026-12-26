import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";

const ACCESS = ["private", "workspace"] as const;
export type Access = (typeof ACCESS)[number];

/** "Who has access" to an agent: Private or Workspace, each with what it means. Only its owner chooses (`disabled` for anyone else). */
export function AccessChoice({ value, disabled = false, onChange }: { value: Access; disabled?: boolean; onChange: (access: Access) => void }) {
  const { t } = useTranslation("agents");
  const id = useId();
  return (
    <fieldset className="space-y-1">
      <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("access.label")}</legend>
      {ACCESS.map((access) => (
        <label key={access} className="flex min-h-11 items-start gap-3 py-1.5 text-[14px]">
          <input
            type="radio"
            name={`${id}-access`}
            value={access}
            checked={value === access}
            disabled={disabled}
            onChange={() => onChange(access)}
            aria-labelledby={`${id}-${access}-word`}
            aria-describedby={`${id}-${access}`}
            className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
          />
          <span>
            <span id={`${id}-${access}-word`}>{t(`access.${access}`)}</span>
            <span id={`${id}-${access}`} className="block text-[12px] text-faint">
              {t(`access.${access}Text`)}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** Who has access to an agent there is, set apart from the form's other fields: opening a private one asks first, and says what the workspace will read. */
export function AgentAccess({
  agent,
  onChanged,
}: {
  agent: { id: string; name: string; access: Access; yours?: boolean };
  onChanged: (access: Access) => void;
}) {
  const { t } = useTranslation("agents");
  const [asking, setAsking] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const set = useMutation(orpc.agents.setAccess.mutationOptions({ onSuccess: (_, { access }) => onChanged(access) }));
  return (
    <div ref={box} className="space-y-1">
      <AccessChoice
        value={agent.access}
        disabled={!agent.yours || set.isPending}
        onChange={(access) => (access === "workspace" ? setAsking(true) : set.mutate({ id: agent.id, access }))}
      />
      {set.error && !asking && (
        <p role="alert" className="text-[13px] text-danger">
          {refusal(set.error, t("access.failed"), ["FORBIDDEN", "CONFLICT"])}
        </p>
      )}
      {asking && (
        <OpenDialog
          agent={agent}
          opening={set.isPending}
          error={set.error && refusal(set.error, t("access.failed"), ["FORBIDDEN", "CONFLICT"])}
          onOpen={() => set.mutate({ id: agent.id, access: "workspace" }, { onSuccess: () => setAsking(false) })}
          onClose={() => {
            set.reset();
            setAsking(false);
          }}
          // The option chosen now: the one that opened it is gone or unchecked.
          onClosed={() => box.current?.querySelector<HTMLInputElement>("input:checked")?.focus()}
        />
      )}
    </div>
  );
}

function OpenDialog({
  agent,
  opening,
  error,
  onOpen,
  onClose,
  onClosed,
}: {
  agent: { id: string; name: string };
  opening: boolean;
  error: string | null;
  onOpen: () => void;
  onClose: () => void;
  onClosed: () => void;
}) {
  const { t } = useTranslation("agents");
  const title = useRef<HTMLHeadingElement>(null);
  // Read at each opening: nobody opens it before they are told what the workspace will read.
  const read = useQuery({ ...orpc.agents.opening.queryOptions({ input: { id: agent.id } }), gcTime: 0 });
  return (
    <Dialog open onOpenChange={(next) => !next && !opening && onClose()}>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          title.current?.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          onClosed();
        }}
      >
        <DialogTitle ref={title} tabIndex={-1} className="wrap-anywhere outline-none">
          {t("access.open.title", { agent: agent.name })}
        </DialogTitle>
        <DialogDescription>{t("access.open.text")}</DialogDescription>
        {read.data?.memory && (
          <p className="text-[14px] text-muted">
            <Trans
              t={t}
              i18nKey="access.open.memory"
              components={{
                look: <Link to="/settings/agents/$id" params={{ id: agent.id }} search={{ tab: "memory" }} onClick={onClose} className="underline" />,
              }}
            />
          </p>
        )}
        {!!read.data?.waiting && <p className="text-[14px] text-muted">{t("access.open.dropped", { count: read.data.waiting })}</p>}
        {(error || read.isError) && (
          <p role="alert" className="text-[13px] text-danger">
            {error ?? t("access.failed")}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={opening} onClick={onClose}>
            {t("access.open.keep")}
          </Button>
          <Button type="button" disabled={opening || read.isFetching} onClick={() => (read.data ? onOpen() : void read.refetch())}>
            {t("access.open.confirm")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
