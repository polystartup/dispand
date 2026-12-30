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

/** "Who has access" to an agent: Private or Workspace, each with what it means. */
export function AccessChoice({
  value,
  disabled = false,
  follows,
  onChange,
}: {
  value: Access;
  disabled?: boolean;
  /** A new agent's skills: Private says it still follows them. */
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

/** Who has access to an agent there is, set apart from the form's other fields: its owner opens a private one, asked first; nothing closes one of the workspace's. */
export function AgentAccess({ agent, onOpened }: { agent: { id: string; name: string; access: Access }; onOpened: () => void }) {
  const { t } = useTranslation("agents");
  const [asking, setAsking] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const set = useMutation(orpc.access.set.mutationOptions({ onSuccess: (saved) => "version" in saved && onOpened() }));
  // Refused, as it consults a private agent not everyone can open, or changed meanwhile: said in the dialog, which stays.
  const said = set.data && ("refused" in set.data ? t("access.open.refused") : "changed" in set.data ? t("access.failed") : null);
  return (
    <div ref={box} tabIndex={-1} className="space-y-1 outline-none">
      {agent.access === "private" ? (
        // The arrow keys choose a radio as they reach it.
        <AccessChoice value={agent.access} disabled={set.isPending} onChange={() => setAsking(true)} />
      ) : (
        <>
          <p className="text-[13px] font-medium text-muted">{t("access.label")}</p>
          <p className="text-[14px]">{t("access.workspaceText")}</p>
        </>
      )}
      {asking && (
        <OpenDialog
          agent={agent}
          opening={set.isPending}
          error={(set.error && refusal(set.error, t("access.failed"))) || said || null}
          onConfirm={(version) =>
            set.mutate(
              { kind: "agent", id: agent.id, access: "workspace", grants: [], version },
              { onSuccess: (saved) => "version" in saved && setAsking(false) },
            )
          }
          onClose={() => {
            set.reset();
            setAsking(false);
          }}
          // The option chosen now, or, opened, what says who has access.
          onClosed={() => (box.current?.querySelector<HTMLInputElement>("input:checked") ?? box.current)?.focus()}
        />
      )}
    </div>
  );
}

/** What opening a private agent does, asked before it is: its title focused first, and Escape keeps it private. */
function OpenDialog({
  agent,
  opening,
  error,
  onConfirm,
  onClose,
  onClosed,
}: {
  agent: { id: string; name: string };
  opening: boolean;
  error: string | null;
  onConfirm: (version: string) => void;
  onClose: () => void;
  onClosed: () => void;
}) {
  const { t } = useTranslation("agents");
  const title = useRef<HTMLHeadingElement>(null);
  // Read at each opening: nobody opens it before they are told what the workspace will read.
  const read = useQuery({ ...orpc.agents.opening.queryOptions({ input: { id: agent.id } }), gcTime: 0 });
  const told = read.data;
  // What the save is checked against: read with it, so a change made meanwhile is refused.
  const item = useQuery({ ...orpc.access.get.queryOptions({ input: { kind: "agent", id: agent.id } }), gcTime: 0 });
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
        {(error || read.isError || item.isError) && (
          <p role="alert" className="text-[13px] text-danger">
            {error ?? t("access.failed")}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={opening} onClick={onClose}>
            {t("access.open.keep")}
          </Button>
          <Button
            type="button"
            disabled={opening || read.isFetching || item.isFetching}
            onClick={() => (read.data && item.data ? onConfirm(item.data.version) : void Promise.all([read.refetch(), item.refetch()]))}
          >
            {t("access.open.confirm")}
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
            i18nKey="access.follows.skills"
            components={{
              skills: (
                <List
                  // In a new tab: what is typed in the agent's form stays.
                  nodes={skills.map((s) => (
                    <Link to="/settings/skills" search={{ skill: s.packageId }} target="_blank" className="underline">
                      {s.name}
                      <span className="sr-only">{t("access.follows.newTab")}</span>
                    </Link>
                  ))}
                />
              ),
            }}
          />{" "}
        </>
      )}
      {t("access.follows.harness")}
    </>
  );
}
