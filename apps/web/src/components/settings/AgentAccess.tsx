import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { List } from "../questions/ProposalPermissions.tsx";

const ACCESS = ["private", "workspace"] as const;
export type Access = (typeof ACCESS)[number];
type SkillUsed = { packageId: string; name: string };

/** "Who has access" to an agent: Private or Workspace, each with what it means. Only its owner chooses (`disabled` for anyone else). */
export function AccessChoice({
  value,
  disabled = false,
  follows,
  onChange,
}: {
  value: Access;
  disabled?: boolean;
  /** A new agent's skills: Private says it still follows them, as making one private does. */
  follows?: SkillUsed[];
  onChange: (access: Access) => void;
}) {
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
              <span className="block">{t(`access.${access}Text`)}</span>
              {access === "private" && follows && (
                <span className="block">
                  <FollowsShared skills={follows} />
                </span>
              )}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** Who has access to an agent there is, set apart from the form's other fields: each change asks first, and says what it does. The arrow keys choose a radio as they reach it. */
export function AgentAccess({
  agent,
  onChanged,
}: {
  agent: { id: string; name: string; access: Access; yours?: boolean; skills: SkillUsed[] };
  onChanged: (access: Access) => void;
}) {
  const { t } = useTranslation("agents");
  const [asking, setAsking] = useState<Access | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const set = useMutation(orpc.agents.setAccess.mutationOptions({ onSuccess: (_, { access }) => onChanged(access) }));
  return (
    <div ref={box} className="space-y-1">
      <AccessChoice value={agent.access} disabled={!agent.yours || set.isPending} onChange={setAsking} />
      {asking && (
        <AccessDialog
          agent={agent}
          to={asking}
          changing={set.isPending}
          error={set.error && refusal(set.error, t("access.failed"), ["FORBIDDEN", "CONFLICT"])}
          onConfirm={() => set.mutate({ id: agent.id, access: asking }, { onSuccess: () => setAsking(null) })}
          onClose={() => {
            set.reset();
            setAsking(null);
          }}
          // The option chosen now: the one that opened it is gone or unchecked.
          onClosed={() => box.current?.querySelector<HTMLInputElement>("input:checked")?.focus()}
        />
      )}
    </div>
  );
}

/** What changing who has access does, asked before it is: its title focused first, and Escape keeps it as it is. */
function AccessDialog({
  agent,
  to,
  changing,
  error,
  onConfirm,
  onClose,
  onClosed,
}: {
  agent: { id: string; name: string; skills: SkillUsed[] };
  to: Access;
  changing: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
  onClosed: () => void;
}) {
  const { t } = useTranslation("agents");
  const title = useRef<HTMLHeadingElement>(null);
  const opens = to === "workspace";
  const words = opens ? "access.open" : "access.close";
  // Read at each opening: nobody opens it before they are told what the workspace will read.
  const read = useQuery({ ...orpc.agents.opening.queryOptions({ input: { id: agent.id } }), gcTime: 0, enabled: opens });
  const told = opens ? read.data : undefined;
  return (
    <Dialog open onOpenChange={(next) => !next && !changing && onClose()}>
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
          {t(`${words}.title`, { agent: agent.name })}
        </DialogTitle>
        <DialogDescription>{t(`${words}.text`)}</DialogDescription>
        {!opens && (
          <p className="text-[14px] wrap-anywhere text-muted">
            <FollowsShared skills={agent.skills} />
          </p>
        )}
        {told?.triggers && <p className="text-[14px] text-muted">{t("access.open.triggers")}</p>}
        {told?.memory && (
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
        {!!told?.waiting && <p className="text-[14px] text-muted">{t("access.open.dropped", { count: told.waiting })}</p>}
        {(error || read.isError) && (
          <p role="alert" className="text-[13px] text-danger">
            {error ?? t("access.failed")}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={changing} onClick={onClose}>
            {t(`${words}.keep`)}
          </Button>
          <Button type="button" disabled={changing || read.isFetching} onClick={() => (!opens || read.data ? onConfirm() : void read.refetch())}>
            {t(`${words}.confirm`)}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** What a private agent still follows: the workspace's shared skills it uses, each a link, and its harness. */
function FollowsShared({ skills }: { skills: SkillUsed[] }) {
  const { t } = useTranslation("agents");
  return (
    <>
      {skills.length > 0 && (
        <>
          <Trans
            t={t}
            i18nKey="access.close.skills"
            components={{
              skills: (
                <List
                  // In a new tab: what is typed in the agent's form stays.
                  nodes={skills.map((s) => (
                    <Link to="/settings/skills" search={{ skill: s.packageId }} target="_blank" className="underline">
                      {s.name}
                      <span className="sr-only">{t("access.close.newTab")}</span>
                    </Link>
                  ))}
                />
              ),
            }}
          />{" "}
        </>
      )}
      {t("access.close.harness")}
    </>
  );
}
