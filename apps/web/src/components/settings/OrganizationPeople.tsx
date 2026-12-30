import { useMutation, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { orpc, type api } from "../../lib/api.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { type Candidate, HandOver, type Items, NO_QUERY, ownedInOrganization, ownedInWorkspace, type Left, useHandOver, useLeftSaid } from "./HandOver.tsx";
import { List } from "./parts.tsx";

type Directory = Awaited<ReturnType<typeof api.organization.directory>>;
type Member = Directory["people"][number];
type Role = "manager" | "member" | "reader";

const selectClass = "h-11 rounded-md border border-input bg-surface px-3 text-sm";

/**
 * Every person of the organization, for its owner, with the workspaces they have a role in: one
 * with no workspace role (just restored, say) is here too. The owner gives a person a role in a
 * workspace, takes it away, removes them from the organization, deletes them, or hands them its
 * ownership (`onTransferred`: the page's own rights have changed).
 */
export function OrganizationPeople({
  retentionDays,
  onTransferred,
}: {
  retentionDays: number;
  onTransferred: (name: string, keepsNoWorkspace: boolean, keptRoles: Record<string, string>) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const directory = useQuery(orpc.organization.directory.queryOptions({ retry: false }));
  const organizationId = useWorkspaces().current?.organizationId ?? "";
  const status = useRef<HTMLParagraphElement>(null);
  const [said, setSaid] = useState("");
  const leftSaid = useLeftSaid();
  // What stayed with the person, after what was done: a removal says it when it handed over less than they owned.
  const done = (text: string, name = "") => ({
    onSuccess: (result: unknown) => setSaid(`${text} ${leftSaid(name, (result as { left?: Left } | null)?.left)}`.trim()),
  });
  const assign = useMutation(orpc.organization.assign.mutationOptions());
  const unassign = useMutation(orpc.organization.unassign.mutationOptions());
  const archive = useMutation(orpc.organization.archiveMember.mutationOptions());
  const remove = useMutation(orpc.organization.removeMember.mutationOptions());
  // Who was confirmed as the new owner, and whether the owner is left with no workspace: a later read of the directory may not say.
  const [heir, setHeir] = useState<{ name: string; noWorkspace: boolean; roles: Record<string, string> }>({ name: "", noWorkspace: false, roles: {} });
  const transfer = useMutation(
    orpc.organization.transferOwnership.mutationOptions({
      // The mutation's own callback, not one of `mutate`'s: the page reads its rights again even if left meanwhile.
      onSuccess: () => onTransferred(heir.name, heir.noWorkspace, heir.roles),
    }),
  );
  const failed = assign.error ?? unassign.error ?? archive.error ?? remove.error ?? transfer.error;
  const busy = assign.isPending || unassign.isPending || archive.isPending || remove.isPending || transfer.isPending;
  if (directory.isError)
    return (
      <p role="alert" className="mt-8">
        {t("organizationPeople.loadFailed")}
      </p>
    );
  if (!directory.data) return null;
  const names = new Map(directory.data.workspaces.map((w) => [w.workspaceId, w.name]));
  // What the owner keeps after handing ownership over: the roles they were given, if any.
  const kept = directory.data.people.flatMap((p) => (p.role === "owner" ? p.workspaces.map((w) => names.get(w.workspaceId)!) : []));
  const youId = directory.data.people.find((p) => p.role === "owner")?.userId;
  // Who may take what a person owns in these workspaces: someone else with a role other than Read-only in each, or the owner.
  const takers = (person: Member, workspaceIds: string[]): Candidate[] =>
    directory.data.people
      .filter(
        (p) =>
          p.userId !== person.userId &&
          (p.role === "owner" || workspaceIds.every((id) => p.workspaces.some((w) => w.workspaceId === id && w.role !== "reader"))),
      )
      .map((p) => ({ userId: p.userId, name: p.name, email: p.email }));
  const act = (run: () => void) => {
    setSaid("");
    assign.reset();
    unassign.reset();
    archive.reset();
    remove.reset();
    transfer.reset();
    status.current?.focus();
    run();
  };
  return (
    <section aria-labelledby="organization-people" className="mt-8">
      <h2 id="organization-people" className="text-[17px] font-medium tracking-tight">
        {t("organizationPeople.title")}
      </h2>
      <p className="mb-3 text-[13px] text-muted">{t("organizationPeople.text")}</p>
      <List>
        {directory.data.people.map((person) => (
          <MemberRow
            key={person.userId}
            person={person}
            directory={directory.data}
            names={names}
            busy={busy}
            retentionDays={retentionDays}
            kept={kept}
            focusStatus={() => status.current?.focus()}
            handOver={(workspaceIds, wide) => ({
              // A removal from the organization reads every workspace they have a role in now, as the server removes them.
              query: wide ? ownedInOrganization(person.userId) : ownedInWorkspace({ organizationId, workspaceId: workspaceIds[0]! }, person.userId),
              name: person.name,
              candidates: () => takers(person, workspaceIds),
              youId,
              self: person.userId === youId,
              ...(wide ? { organization: true } : {}),
            })}
            onRemove={(items) =>
              act(() => remove.mutate({ userId: person.userId, items }, done(t("organizationPeople.left", { name: person.name }), person.name)))
            }
            onTransfer={() => {
              setHeir({
                name: person.name,
                noWorkspace: kept.length === 0,
                roles: Object.fromEntries(directory.data.people.flatMap((p) => (p.role === "owner" ? p.workspaces.map((w) => [w.workspaceId, w.role]) : []))),
              });
              act(() => transfer.mutate({ userId: person.userId }));
            }}
            onAssign={(workspaceId, role) =>
              act(() =>
                assign.mutate(
                  { userId: person.userId, workspaceId, role },
                  done(t("organizationPeople.added", { name: person.name, workspace: names.get(workspaceId) })),
                ),
              )
            }
            onUnassign={(workspaceId, items) =>
              act(() =>
                unassign.mutate(
                  { userId: person.userId, workspaceId, items },
                  done(t("organizationPeople.taken", { name: person.name, workspace: names.get(workspaceId) }), person.name),
                ),
              )
            }
            onDelete={(items) => act(() => archive.mutate({ userId: person.userId, items }, done(t("people.deleted", { name: person.name }), person.name)))}
          />
        ))}
      </List>
      {failed && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {failed.message}
        </p>
      )}
      <p ref={status} tabIndex={-1} role="status" className="mt-3 text-sm text-muted">
        {busy ? t("organizationPeople.saving") : said}
      </p>
    </section>
  );
}

function RoleOptions() {
  const { t } = useTranslation("settings");
  return (
    <>
      <option value="member">{t("people.role.member")}</option>
      <option value="manager">{t("people.role.manager")}</option>
      <option value="reader">{t("people.role.reader")}</option>
    </>
  );
}

function MemberRow({
  person,
  directory,
  names,
  busy,
  retentionDays,
  kept,
  focusStatus,
  handOver,
  onAssign,
  onUnassign,
  onRemove,
  onTransfer,
  onDelete,
}: {
  person: Member;
  directory: Directory;
  names: Map<string, string>;
  busy: boolean;
  retentionDays: number;
  kept: string[];
  focusStatus: () => void;
  /** What a removal from these workspaces asks of what the person owns. */
  handOver: (workspaceIds: string[], wide?: boolean) => HandOverAsk;
  onAssign: (workspaceId: string, role: Role) => void;
  onUnassign: (workspaceId: string, items?: Items) => void;
  onRemove: (items?: Items) => void;
  onTransfer: () => void;
  onDelete: (items?: Items) => void;
}) {
  const { t } = useTranslation("settings");
  const owner = person.role === "owner";
  const open = directory.workspaces.filter((w) => !person.workspaces.some((p) => p.workspaceId === w.workspaceId));
  const [workspaceId, setWorkspaceId] = useState("");
  const [role, setRole] = useState<Role>("member");
  const confirm = { busy, focusStatus };
  const everywhere = person.workspaces.map((w) => w.workspaceId);
  const picked = open.some((w) => w.workspaceId === workspaceId) ? workspaceId : (open[0]?.workspaceId ?? "");
  return (
    <li className="flex flex-col gap-3 px-5 py-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-40">
          <p className="break-words text-[15px] font-medium">{person.name}</p>
          <p className="break-all text-[13px] text-muted">{person.email}</p>
        </div>
        <span className="text-sm text-muted">{owner ? t("people.role.owner") : t("organizationPeople.member")}</span>
        {!owner && (
          <div className="flex flex-wrap gap-2">
            <Confirm
              {...confirm}
              label={t("organizationPeople.makeOwner")}
              aria={t("organizationPeople.makeOwnerPerson", { name: person.name })}
              title={t("organizationPeople.makeOwnerConfirm", { name: person.name })}
              effect={`${t("organizationPeople.makeOwnerEffect", { name: person.name, email: person.email })} ${
                kept.length ? t("organizationPeople.makeOwnerKeeps", { workspaces: kept }) : t("organizationPeople.makeOwnerKeepsNone", { name: person.name })
              }`}
              onConfirm={onTransfer}
            />
            <Confirm
              {...confirm}
              label={t("organizationPeople.leave")}
              aria={t("organizationPeople.leavePerson", { name: person.name })}
              title={t("organizationPeople.leaveConfirm", { name: person.name })}
              effect={t("organizationPeople.leaveEffect", { email: person.email })}
              handOver={everywhere.length ? handOver(everywhere, true) : undefined}
              onConfirm={onRemove}
            />
            <Confirm
              {...confirm}
              label={t("people.delete")}
              aria={t("people.deletePerson", { name: person.name })}
              title={t("people.deleteConfirm", { name: person.name })}
              effect={t("people.deleteEffect", { email: person.email, days: retentionDays })}
              handOver={everywhere.length ? handOver(everywhere, true) : undefined}
              onConfirm={onDelete}
            />
          </div>
        )}
      </div>
      {owner ? (
        <p className="text-[13px] text-muted">{t("organizationPeople.everyWorkspace")}</p>
      ) : (
        <>
          {person.workspaces.length === 0 ? (
            <p className="text-[13px] text-muted">{t("organizationPeople.noWorkspace")}</p>
          ) : (
            <WorkspaceRoles person={person} names={names} confirm={confirm} handOver={handOver} onUnassign={onUnassign} />
          )}
          {open.length > 0 && (
            <form
              className="flex flex-wrap items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (picked) onAssign(picked, role);
              }}
            >
              <label className="sr-only" htmlFor={`add-workspace-${person.userId}`}>
                {t("organizationPeople.workspaceFor", { name: person.name })}
              </label>
              <select
                id={`add-workspace-${person.userId}`}
                className={selectClass}
                value={picked}
                disabled={busy}
                onChange={(e) => setWorkspaceId(e.target.value)}
              >
                {open.map((w) => (
                  <option key={w.workspaceId} value={w.workspaceId}>
                    {w.name}
                  </option>
                ))}
              </select>
              <label className="sr-only" htmlFor={`add-role-${person.userId}`}>
                {t("organizationPeople.roleFor", { name: person.name })}
              </label>
              <select
                id={`add-role-${person.userId}`}
                className={selectClass}
                value={role}
                disabled={busy}
                onChange={(e) => setRole(e.target.value === "manager" || e.target.value === "reader" ? e.target.value : "member")}
              >
                <RoleOptions />
              </select>
              <SaveButton
                pending={busy}
                size="sm"
                variant="outline"
                disabled={busy || !picked}
                aria-label={t("organizationPeople.addPerson", { name: person.name })}
              >
                {t("organizationPeople.add")}
              </SaveButton>
            </form>
          )}
        </>
      )}
    </li>
  );
}

/** The workspaces a person has a role in, each with the button that takes it away, asking first. */
function WorkspaceRoles({
  person,
  names,
  confirm,
  handOver,
  onUnassign,
}: {
  person: Member;
  names: Map<string, string>;
  confirm: { busy: boolean; focusStatus: () => void };
  handOver: (workspaceIds: string[], wide?: boolean) => HandOverAsk;
  onUnassign: (workspaceId: string, items?: Items) => void;
}) {
  const { t } = useTranslation("settings");
  return (
    <ul className="flex flex-wrap gap-2" aria-label={t("organizationPeople.workspacesOf", { name: person.name })}>
      {person.workspaces.map((w) => {
        const workspace = names.get(w.workspaceId);
        return (
          <li key={w.workspaceId} className="flex items-center gap-2 rounded-full bg-hover pl-3 pr-1 py-0.5 text-[13px]">
            <span>{t("organizationPeople.roleIn", { workspace, role: t(`people.role.${w.role}`) })}</span>
            <Confirm
              {...confirm}
              variant="ghost"
              label={t("organizationPeople.remove")}
              aria={t("organizationPeople.take", { name: person.name, workspace })}
              title={t("organizationPeople.takeConfirm", { name: person.name, workspace })}
              effect={t("organizationPeople.takeEffect", { name: person.name, workspace })}
              handOver={handOver([w.workspaceId])}
              onConfirm={(items) => onUnassign(w.workspaceId, items)}
            />
          </li>
        );
      })}
    </ul>
  );
}

/** What a removal asks of what the person owns (`HandOver`): its counts, its name, and who may take them. */
export type HandOverAsk = {
  query: Parameters<typeof useHandOver>[0];
  name: string;
  candidates: () => Candidate[];
  youId?: string;
  /** The remover removes themselves. */
  self?: boolean;
  organization?: boolean;
};

/**
 * A button that asks before it acts; once confirmed, the focus goes to where the outcome is said. `handOver`: it also asks what becomes
 * of what the person owns, and gives the choice to `onConfirm`.
 */
export function Confirm({
  label,
  aria,
  title,
  effect,
  busy,
  focusStatus,
  onConfirm,
  handOver,
  variant = "outline",
}: {
  label: string;
  aria: string;
  title: string;
  effect: string;
  busy: boolean;
  focusStatus: () => void;
  onConfirm: (items?: Items) => void;
  handOver?: HandOverAsk;
  variant?: "outline" | "ghost";
}) {
  const { t } = useTranslation(["common", "settings"]);
  const [open, setOpen] = useState(false);
  const submitted = useRef(false);
  const ask = useHandOver(handOver?.query ?? NO_QUERY, open && handOver !== undefined, handOver?.self);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next && busy) return;
        if (next) ask.reset();
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant={variant} aria-disabled={busy} aria-label={aria}>
          {label}
        </Button>
      </DialogTrigger>
      <DialogContent
        onCloseAutoFocus={(event) => {
          if (!submitted.current) return;
          event.preventDefault();
          submitted.current = false;
          focusStatus();
        }}
      >
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="wrap-anywhere">{effect}</DialogDescription>
        {handOver && <HandOver state={ask} {...handOver} />}
        <div className="flex flex-wrap justify-end gap-2">
          <DialogClose asChild>
            <Button variant="outline">{t("actions.cancel")}</Button>
          </DialogClose>
          <Button
            variant="destructive"
            aria-disabled={ask.missing || ask.loading}
            onClick={() => {
              if (ask.missing || ask.loading) return;
              submitted.current = true;
              setOpen(false);
              onConfirm(ask.items);
            }}
          >
            {ask.missing ? t("settings:handOver.missing") : label}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
