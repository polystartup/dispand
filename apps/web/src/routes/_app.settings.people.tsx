import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { z } from "zod";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { PageHeader } from "../components/Placeholder.tsx";
import { DataRetention } from "../components/settings/DataRetention.tsx";
import { DeleteWorkspace } from "../components/settings/DeleteWorkspace.tsx";
import { DeletedPeople } from "../components/settings/DeletedPeople.tsx";
import { MoveWorkspace } from "../components/settings/MoveWorkspace.tsx";
import { Names } from "../components/settings/Names.tsx";
import { OrganizationPeople } from "../components/settings/OrganizationPeople.tsx";
import { WorkspaceInvitations } from "../components/settings/WorkspaceInvitations.tsx";
import { focusOnMount, List } from "../components/settings/parts.tsx";
import { orpc, type api } from "../lib/api.ts";
import { noteHandover } from "../lib/handover-notice.ts";
import { useWorkspaces } from "../lib/workspace.tsx";

export const Route = createFileRoute("/_app/settings/people")({ component: People, validateSearch: z.object({ person: z.string().optional() }) });

type Scope = { organizationId: string; workspaceId: string };

function People() {
  const { t } = useTranslation("settings");
  const managed = useQuery(orpc.workspace.managed.queryOptions({ gcTime: 0 }));
  // Only the tab's workspace: another one the person manages is managed from its own tab.
  const { current, workspaces } = useWorkspaces();
  const scope = managed.data?.find((m) => m.workspaceId === current?.workspaceId);
  // The organization's owner invites to several of its workspaces at once, when it has several.
  const owned = current?.role === "owner" ? workspaces.filter((w) => w.organizationId === current.organizationId) : [];
  const router = useRouter();
  const [newOwner, setNewOwner] = useState<string>();
  // The root's guard holds the person's roles: read again, as their ownership is gone.
  const transferred = async (name: string, noWorkspace: boolean) => {
    // With no role left, the invalidation replaces this page with the no-workspace screen, which says it.
    if (noWorkspace) noteHandover(name);
    await router.invalidate();
    setNewOwner(name);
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
      {managed.isLoadingError ? (
        <p role="alert">{t("people.loadFailed")}</p>
      ) : !managed.data ? (
        <p role="status">{t("loading")}</p>
      ) : scope ? (
        <>
          <Names workspaceName={scope.workspaceName} organizationName={scope.organizationName} owner={current?.role === "owner"} />
          <WorkspacePeople
            key={scope.workspaceId}
            scope={scope}
            choices={owned.length > 1 ? owned.map(({ workspaceId, name }) => ({ workspaceId, name })) : undefined}
          />
        </>
      ) : (
        <p>{t("people.unavailable")}</p>
      )}
      {/* The people the organization deleted, and its data retention: its owner's only. */}
      {current?.role === "owner" && <OwnerSections key={current.organizationId} workspace={current} onTransferred={transferred} />}
    </>
  );
}

/** What only the organization's owner manages: all its people, those it deleted, its data retention, and a workspace's copy or its deletion. */
function OwnerSections({
  workspace,
  onTransferred,
}: {
  workspace: { workspaceId: string; name: string };
  onTransferred: (name: string, noWorkspace: boolean) => void;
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

function WorkspacePeople({
  scope: workspace,
  choices,
}: {
  scope: Awaited<ReturnType<typeof api.workspace.managed>>[number];
  choices?: { workspaceId: string; name: string }[];
}) {
  const scope = { workspaceId: workspace.workspaceId, organizationId: workspace.organizationId };
  return (
    <>
      <Directory scope={scope} />
      <WorkspaceInvitations scope={scope} names={workspace} choices={choices} />
    </>
  );
}

function Directory({ scope }: { scope: Scope }) {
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
  const status = useRef<HTMLParagraphElement>(null);
  const remove = useMutation(orpc.workspace.removePerson.mutationOptions());
  const [name, setName] = useState("");
  if (people.isError || people.fetchStatus === "paused") return <p role="alert">{t("people.loadFailed")}</p>;
  if (!people.data || !people.isFetchedAfterMount) return <p role="status">{t("loading")}</p>;

  return (
    <>
      <PeopleList
        people={people.data}
        busy={remove.isPending}
        focusStatus={() => status.current?.focus()}
        onRemove={(person) => {
          setName(person.name);
          remove.mutate({ ...scope, userId: person.userId });
        }}
      />
      {remove.isError && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {t("people.removeFailed")}
        </p>
      )}
      <p ref={status} tabIndex={-1} role="status" className="mt-3 text-sm text-muted">
        {remove.isPending ? t("people.removing", { name }) : remove.isSuccess && t("people.removed", { name })}
      </p>
    </>
  );
}

type Person = Awaited<ReturnType<typeof api.workspace.people>>[number];

function PeopleList({ people, busy, focusStatus, onRemove }: { people: Person[]; busy: boolean; focusStatus: () => void; onRemove: (person: Person) => void }) {
  const { t } = useTranslation(["settings", "common"]);
  const { person: target } = Route.useSearch();
  const submitted = useRef(false);
  const [selected, setSelected] = useState<string>();
  return (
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
          <span className="text-sm text-muted">{t(`people.role.${person.role}`)}</span>
          {person.role !== "owner" && (
            <Dialog
              open={selected === person.userId}
              onOpenChange={(open) => {
                if (!open || !busy) setSelected(open ? person.userId : undefined);
              }}
            >
              <DialogTrigger asChild>
                <Button size="sm" variant="outline" aria-disabled={busy} aria-label={t("people.removePerson", { name: person.name })}>
                  {t("people.remove")}
                </Button>
              </DialogTrigger>
              <DialogContent
                onCloseAutoFocus={(event) => {
                  if (submitted.current) {
                    event.preventDefault();
                    submitted.current = false;
                    focusStatus();
                  }
                }}
              >
                <DialogTitle>{t("people.confirm", { name: person.name })}</DialogTitle>
                <DialogDescription>{t("people.effect", { email: person.email })}</DialogDescription>
                <div className="flex justify-end gap-2">
                  <DialogClose asChild>
                    <Button variant="outline">{t("common:actions.cancel")}</Button>
                  </DialogClose>
                  <Button
                    variant="destructive"
                    onClick={() => {
                      submitted.current = true;
                      setSelected(undefined);
                      onRemove(person);
                    }}
                  >
                    {t("people.remove")}
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
          )}
        </li>
      ))}
    </List>
  );
}
