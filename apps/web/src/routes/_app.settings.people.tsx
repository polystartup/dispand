import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate, useRouteContext, useRouter } from "@tanstack/react-router";
import { z } from "zod";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { PageHeader } from "../components/Placeholder.tsx";
import { DataRetention } from "../components/settings/DataRetention.tsx";
import { DeleteWorkspace } from "../components/settings/DeleteWorkspace.tsx";
import { DeletedPeople } from "../components/settings/DeletedPeople.tsx";
import { MoveWorkspace } from "../components/settings/MoveWorkspace.tsx";
import { Names } from "../components/settings/Names.tsx";
import { HandOver, type Items, ownedInWorkspace, useHandOver, useLeftSaid } from "../components/settings/HandOver.tsx";
import { Confirm, type HandOverAsk, OrganizationPeople } from "../components/settings/OrganizationPeople.tsx";
import { TeamsSection } from "../components/settings/TeamsSection.tsx";
import { WorkspaceInvitations } from "../components/settings/WorkspaceInvitations.tsx";
import { focusOnMount, List } from "../components/settings/parts.tsx";
import { orpc, type api } from "../lib/api.ts";
import { noteHandover } from "../lib/handover-notice.ts";
import { useCan } from "../lib/can.ts";
import { useWorkspaces } from "../lib/workspace.tsx";

export const Route = createFileRoute("/_app/settings/people")({ component: People, validateSearch: z.object({ person: z.string().optional() }) });

type Scope = { organizationId: string; workspaceId: string };

function People() {
  const { t } = useTranslation("settings");
  // Only the tab's workspace: another one the person manages is managed from its own tab.
  const { current, workspaces, applyRoles } = useWorkspaces();
  const teams = { manager: useCan("teams"), viewerId: useRouteContext({ from: "__root__", select: (context) => context.auth.user?.id }) };
  // Who holds Invite and remove people, by role or through a team, sees the directory and the invitations.
  const directory = useCan("people");
  const owner = current?.role === "owner";
  // The names a manager renames, listed by the role: anyone else makes no call only a manager may.
  const managed = useQuery({ ...orpc.workspace.managed.queryOptions({ gcTime: 0 }), enabled: owner || current?.role === "manager" });
  const listed = managed.data?.find((m) => m.workspaceId === current?.workspaceId);
  const here = current && { organizationId: current.organizationId, workspaceId: current.workspaceId };
  // The organization's owner invites to several of its workspaces at once, when it has several.
  const owned = owner ? workspaces.filter((w) => w.organizationId === current.organizationId) : [];
  const router = useRouter();
  const [newOwner, setNewOwner] = useState<string>();
  // The root's guard holds the person's roles: read again, as their ownership is gone.
  const transferred = async (name: string, noWorkspace: boolean, keptRoles: Record<string, string>) => {
    // With no role left, the invalidation replaces this page with the no-workspace screen, which says it.
    if (noWorkspace) noteHandover(name);
    // A role that stays Read-only is said by the role-changed notice: applied, the page would turn to "You can't open this".
    if (keptRoles[current?.workspaceId ?? ""] !== "reader") applyRoles();
    await router.invalidate();
    setNewOwner(name);
  };
  // As with a handover: a role that stays Read-only is said by the role-changed notice.
  const ownRole = (role: string) => {
    if (role !== "reader") applyRoles();
    void router.invalidate();
  };
  return (
    <>
      <PageHeader title={t("people.title")} />
      {newOwner && (
        <p ref={focusOnMount} tabIndex={-1} role="status" className="mb-4 text-sm text-muted">
          {t("organizationPeople.madeOwner", { name: newOwner })}
        </p>
      )}
      {/* A later read that fails takes nothing away: an open invitation dialog may hold a link that is shown once. */}
      {!current || !here ? (
        <p>{t("people.unavailable")}</p>
      ) : managed.isLoadingError ? (
        <p role="alert">{t("people.loadFailed")}</p>
      ) : managed.isLoading ? (
        <p role="status">{t("loading")}</p>
      ) : (
        <>
          {listed && <Names workspaceName={listed.workspaceName} organizationName={listed.organizationName} owner={owner} />}
          {/* The teams stay mounted as Invite and remove people comes or goes: an open team dialog keeps its changes. */}
          {directory && <Directory key={`directory-${current.workspaceId}`} scope={here} owner={owner} viewerId={teams.viewerId} onOwnRole={ownRole} />}
          <TeamsSection scope={here} {...teams} />
          {directory && (
            <WorkspaceInvitations
              key={`invitations-${current.workspaceId}`}
              scope={here}
              names={{ workspaceName: listed?.workspaceName ?? current.name, organizationName: listed?.organizationName }}
              choices={owned.length > 1 ? owned.map(({ workspaceId, name }) => ({ workspaceId, name })) : undefined}
            />
          )}
        </>
      )}
      {/* The people the organization deleted, and its data retention: its owner's only. */}
      {owner && <OwnerSections key={current.organizationId} workspace={current} onTransferred={transferred} />}
    </>
  );
}

/** What only the organization's owner manages: all its people, those it deleted, its data retention, and a workspace's copy or its deletion. */
function OwnerSections({
  workspace,
  onTransferred,
}: {
  workspace: { workspaceId: string; name: string };
  onTransferred: (name: string, noWorkspace: boolean, keptRoles: Record<string, string>) => void;
}) {
  const retention = useQuery(orpc.organization.retention.queryOptions());
  const navigate = useNavigate();
  return (
    <>
      {retention.data && <OrganizationPeople retentionDays={retention.data.personDays} onTransferred={onTransferred} />}
      <DeletedPeople />
      <DataRetention />
      <MoveWorkspace key={workspace.workspaceId} workspace={workspace} onLoad={() => void navigate({ to: "/settings/people/load" })} />
      <DeleteWorkspace />
    </>
  );
}

/**
 * `owner`: the reader owns the organization, so may turn a member's two-factor off. `onOwnRole`: the reader changed their own
 * role, so the next read of it applies at once.
 */
function Directory({ scope, owner, viewerId, onOwnRole }: { scope: Scope; owner: boolean; viewerId?: string; onOwnRole: (role: Role) => void }) {
  const { t } = useTranslation("settings");
  const people = useQuery(
    orpc.workspace.people.queryOptions({
      input: scope,
      gcTime: 0,
      refetchInterval: 5000,
      refetchIntervalInBackground: true,
      retry: false,
    }),
  );
  // Only the owner's list says who belongs to another organization too. `OrganizationPeople`, below, reads it: this only watches it.
  const directory = useQuery({ ...orpc.organization.directory.queryOptions(), enabled: false });
  const status = useRef<HTMLParagraphElement>(null);
  const remove = useMutation(orpc.workspace.removePerson.mutationOptions());
  const me = useQuery(orpc.auth.me.queryOptions());
  const leftSaid = useLeftSaid();
  const disable = useMutation(orpc.organization.disableTwoFactor.mutationOptions());
  // An Admin, the organization's owner included, changes the role of someone already here.
  const admin = useQuery(orpc.workspace.builtinTeams.queryOptions({ gcTime: 0, retry: false })).data?.viewerIsAdmin;
  const assign = useMutation(orpc.workspace.setRole.mutationOptions());
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>("member");
  // One outcome is said at a time: the last action's.
  const act = (person: Person, run: () => void) => {
    remove.reset();
    disable.reset();
    assign.reset();
    setName(person.name);
    run();
  };
  const said = () => {
    if (remove.isPending) return t("people.removing", { name });
    if (disable.isPending) return t("people.twoFactorTurningOff", { name });
    if (remove.isSuccess) return `${t("people.removed", { name })} ${leftSaid(name, "left" in remove.data ? remove.data.left : undefined)}`.trim();
    if (assign.isSuccess)
      return `${t(role === "reader" ? "people.nowReadOnly" : "people.nowRole", { name, role: t(`people.role.${role}`) })} ${leftSaid(name, "left" in assign.data ? assign.data.left : undefined)}`.trim();
    return disable.isSuccess && t("people.twoFactorTurnedOff", { name });
  };
  if (people.isError || people.fetchStatus === "paused") return <p role="alert">{t("people.loadFailed")}</p>;
  if (!people.data || !people.isFetchedAfterMount) return <p role="status">{t("loading")}</p>;

  return (
    <>
      <PeopleList
        people={people.data}
        onlyHere={new Set((owner ? directory.data?.people : undefined)?.filter((p) => p.role !== "owner" && !p.elsewhere).map((p) => p.userId))}
        busy={remove.isPending || disable.isPending || assign.isPending}
        saving={assign.isPending ? assign.variables.userId : undefined}
        focusStatus={() => status.current?.focus()}
        handOver={(person) => ({
          query: ownedInWorkspace(scope, person.userId),
          name: person.name,
          // Who keeps a role other than Read-only here, never the person removed.
          candidates: () =>
            people.data.filter((p) => p.userId !== person.userId && p.role !== "reader").map((p) => ({ userId: p.userId, name: p.name, email: p.email })),
          youId: me.data?.ownerId,
          // Until who you are is known, as if it were you: no deleting that the server would refuse.
          self: !me.data || person.userId === me.data.ownerId,
        })}
        onRemove={(person, items) => act(person, () => remove.mutate({ ...scope, userId: person.userId, items }))}
        onDisableTwoFactor={(person) => act(person, () => disable.mutate({ userId: person.userId }))}
        viewerId={viewerId}
        onRole={
          admin
            ? (person, next, onSuccess, items) =>
                act(person, () => {
                  setRole(next);
                  assign.mutate(
                    { userId: person.userId, role: next, items },
                    {
                      onSuccess: () => {
                        onSuccess();
                        if (person.userId === viewerId) onOwnRole(next);
                      },
                    },
                  );
                })
            : undefined
        }
      />
      {(remove.isError || disable.isError || assign.isError) && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {remove.isError ? t("people.removeFailed") : (disable.error ?? assign.error)?.message}
        </p>
      )}
      <p ref={status} tabIndex={-1} role="status" className="mt-3 text-sm text-muted">
        {said()}
      </p>
    </>
  );
}

type Person = Awaited<ReturnType<typeof api.workspace.people>>[number];
type Role = "manager" | "member" | "reader";
const ROLE_CHOICES = ["manager", "member", "reader"] as const;

/**
 * The role a person has, for an Admin to pick another and save it: Read-only asks first, and so does lowering one's own role
 * (`self`), which only another Admin or the organization's owner gives back. The selector stays enabled while it saves, so it
 * can hold the focus.
 */
function RoleForm({
  person,
  self,
  busy,
  saving,
  handOver,
  onRole,
}: {
  person: Person;
  self: boolean;
  busy: boolean;
  saving: boolean;
  handOver: HandOverAsk;
  onRole: (role: Role, onSuccess: () => void, items?: Items) => void;
}) {
  const { t } = useTranslation("settings");
  // Undefined: the role they have.
  const [picked, setPicked] = useState<Role>();
  const [asking, setAsking] = useState(false);
  const select = useRef<HTMLSelectElement>(null);
  const role = picked ?? person.role;
  // Kept when it fails, or when another is picked meanwhile.
  const save = (next: Role, items?: Items) => onRole(next, () => setPicked((now) => (now === next ? undefined : now)), items);
  // Made Read-only, they own nothing that runs: what they own is asked about, as when they are removed.
  const ask = useHandOver(handOver.query, asking, handOver.self);
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!picked) return;
        if (picked === "reader") {
          ask.reset();
          return setAsking(true);
        }
        select.current?.focus();
        save(picked);
      }}
    >
      <label className="sr-only" htmlFor={`role-${person.userId}`}>
        {t("organizationPeople.roleFor", { name: person.name })}
      </label>
      <select
        id={`role-${person.userId}`}
        ref={select}
        className="h-11 rounded-md border border-input bg-surface px-3 text-sm"
        value={role}
        onChange={(e) => setPicked(e.target.value as Role)}
      >
        {ROLE_CHOICES.map((choice) => (
          <option key={choice} value={choice}>
            {t(`roleChoice.${choice}`)}
          </option>
        ))}
      </select>
      <SaveButton
        pending={saving}
        size="sm"
        variant="outline"
        disabled={busy || role === person.role}
        aria-label={t("people.changeRolePerson", { name: person.name })}
      >
        {t("people.changeRole")}
      </SaveButton>
      <Dialog
        open={asking}
        onOpenChange={(open) => {
          setAsking(open);
          if (!open) setPicked(undefined);
        }}
      >
        <DialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            select.current?.focus();
          }}
        >
          <DialogTitle>
            {self ? t("people.lowerOwnConfirm", { role: t(`people.role.${picked ?? person.role}`) }) : t("people.readOnlyConfirm", { name: person.name })}
          </DialogTitle>
          <DialogDescription>{self ? t("people.lowerOwnReadOnlyEffect") : t("people.readOnlyEffect")}</DialogDescription>
          <HandOver state={ask} {...handOver} readOnly />
          <div className="flex flex-wrap justify-end gap-2">
            <DialogClose asChild>
              <Button variant="outline">{self ? t("people.keepOwnRole") : t("people.keepRole", { role: t(`people.role.${person.role}`) })}</Button>
            </DialogClose>
            <Button
              variant="destructive"
              aria-disabled={ask.missing || ask.loading}
              onClick={() => {
                if (ask.missing || ask.loading) return;
                setAsking(false);
                save("reader", ask.items);
              }}
            >
              {ask.missing
                ? t("handOver.missing")
                : self
                  ? t("people.lowerOwn", { role: t(`people.role.${picked ?? person.role}`) })
                  : t("people.makeReadOnly")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </form>
  );
}

function PeopleList({
  people,
  onlyHere,
  busy,
  saving,
  focusStatus,
  handOver,
  onRemove,
  onDisableTwoFactor,
  onRole,
  viewerId,
}: {
  people: Person[];
  /** Whose two-factor the viewer may turn off: the organization's members who belong to no other, for its owner; nobody, for a manager. */
  onlyHere: Set<string>;
  busy: boolean;
  /** Whose role is being saved. */
  saving?: string;
  focusStatus: () => void;
  /** What removing the person, or making them Read-only, asks of what they own. */
  handOver: (person: Person) => HandOverAsk;
  onRemove: (person: Person, items?: Items) => void;
  onDisableTwoFactor: (person: Person) => void;
  /** Only for an Admin. */
  onRole?: (person: Person, role: Role, onSuccess: () => void, items?: Items) => void;
  viewerId?: string;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const { person: target } = Route.useSearch();
  return (
    <>
      <List>
        {people.map((person) => (
          <li
            key={person.userId}
            ref={target === person.userId ? focusOnMount : undefined}
            tabIndex={target === person.userId ? -1 : undefined}
            className={`flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-4 ${target === person.userId ? "bg-active" : ""}`}
          >
            <div className="min-w-0 flex-1 basis-40">
              <p className="break-words text-[15px] font-medium">{person.name}</p>
              <p className="break-all text-[13px] text-muted">{person.email}</p>
            </div>
            <span className="basis-40 break-words text-sm text-muted">
              {person.teams.length ? (
                person.teams.map((team) => team.name).join(", ")
              ) : (
                <>
                  <span aria-hidden>—</span>
                  <span className="sr-only">{t("teams.noTeam")}</span>
                </>
              )}
            </span>
            {onRole && person.role !== "owner" ? (
              <RoleForm
                person={person}
                self={person.userId === viewerId}
                busy={busy}
                saving={saving === person.userId}
                handOver={handOver(person)}
                onRole={(role, onSuccess, items) => onRole(person, role, onSuccess, items)}
              />
            ) : (
              <span className="text-sm text-muted">{t(`people.role.${person.role}`)}</span>
            )}
            <span className="flex gap-1 text-sm text-muted">
              <span>{t("people.twoFactor")}</span>
              {person.twoFactor ? (
                <span className="text-foreground">{t("people.twoFactorOn")}</span>
              ) : (
                <>
                  <span aria-hidden>—</span>
                  <span className="sr-only">{t("people.twoFactorOff")}</span>
                </>
              )}
            </span>
            {onlyHere.has(person.userId) && person.twoFactor && (
              <Confirm
                label={t("people.turnOffTwoFactor")}
                aria={t("people.turnOffTwoFactorPerson", { name: person.name })}
                title={t("people.turnOffTwoFactorConfirm", { name: person.name })}
                effect={t("people.turnOffTwoFactorEffect", { name: person.name })}
                busy={busy}
                focusStatus={focusStatus}
                onConfirm={() => onDisableTwoFactor(person)}
              />
            )}
            {person.role !== "owner" && (
              <Confirm
                label={t("people.remove")}
                aria={t("people.removePerson", { name: person.name })}
                title={t("people.confirm", { name: person.name })}
                effect={t("people.effect", { email: person.email })}
                busy={busy}
                focusStatus={focusStatus}
                handOver={handOver(person)}
                onConfirm={(items) => onRemove(person, items)}
              />
            )}
          </li>
        ))}
      </List>
    </>
  );
}
