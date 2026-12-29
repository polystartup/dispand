import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { refusal } from "../../lib/refusal.ts";
import { FormField, List } from "./parts.tsx";

type Scope = Parameters<typeof api.workspace.invitations>[0];
/** The organization's name, when the page knows it: a manager's list says it, a team's permission doesn't. */
type Names = { workspaceName: string; organizationName?: string };
type Invitation = Awaited<ReturnType<typeof api.workspace.invitations>>[number];
type Role = Invitation["role"];
type Emailed = Awaited<ReturnType<typeof api.workspace.invite>>["emailed"];
/** The organization's workspaces its owner may invite to at once: only an owner's, and only with more than one. */
type Choices = { workspaceId: string; name: string }[];

export function WorkspaceInvitations({ scope, names, choices }: { scope: Scope; names: Names; choices?: Choices }) {
  const { t } = useTranslation("settings");
  const format = useFormat();
  const client = useQueryClient();
  const options = orpc.workspace.invitations.queryOptions({ input: scope, gcTime: 0, refetchInterval: 5000, refetchIntervalInBackground: true, retry: false });
  const pending = useQuery(options);
  const refresh = () => client.invalidateQueries({ queryKey: options.queryKey });
  async function rememberInvitation(row: Invitation) {
    await client.cancelQueries({ queryKey: options.queryKey });
    // A slower creation response must not repopulate a directory that a newer read denied.
    if (client.getQueryState(options.queryKey)?.status === "success") {
      client.setQueryData(options.queryKey, (rows) => rows && [...rows.filter((old) => old.email !== row.email), row]);
    }
    void refresh();
  }
  const revoke = useMutation(orpc.workspace.revokeInvitation.mutationOptions());
  const status = useRef<HTMLParagraphElement>(null);
  const refused = pending.error && "code" in pending.error && ["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"].includes(String(pending.error.code));
  const offline = pending.fetchStatus === "paused";
  const read = !pending.isPending && pending.isFetchedAfterMount;
  if (refused || (offline && !read)) return <p role="alert">{t("invitations.loadFailed")}</p>;
  if (!read) return <p role="status">{t("loading")}</p>;
  // Offline, only the list goes: an open dialog may hold a link that is shown once.
  const rows = pending.isSuccess && !offline ? pending.data : undefined;

  return (
    <section aria-labelledby="invitations-title" className="mt-8">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 id="invitations-title" className="text-lg font-semibold">
          {t("invitations.title")}
        </h2>
        <CreateInvitation scope={scope} names={names} choices={choices} pending={rows} onCreated={rememberInvitation} />
      </div>
      {!rows ? (
        <p role="alert">{t("invitations.loadFailed")}</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted">{t("invitations.empty")}</p>
      ) : (
        <List>
          {rows.map((invitation) => (
            <li key={invitation.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
              <div className="min-w-0">
                <p className="break-all font-medium">{invitation.email}</p>
                <p className="text-sm text-muted">
                  {t("invitations.detail", { role: t(`people.role.${invitation.role}`), date: format.dateTime(invitation.expiresAt) })}
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={revoke.isPending}
                aria-label={t("invitations.revokeFor", { email: invitation.email })}
                onClick={() => {
                  status.current?.focus();
                  revoke.mutate({ ...scope, id: invitation.id });
                }}
              >
                {t("invitations.revoke")}
              </Button>
            </li>
          ))}
        </List>
      )}
      {revoke.error && (
        <p role="alert" className="mt-2 text-sm text-danger">
          {refusal(revoke.error, t("invitations.revokeFailed"))}
        </p>
      )}
      <p role="status" ref={status} tabIndex={-1} className="mt-2 text-sm text-muted">
        {revoke.isPending ? t("invitations.revoking") : revoke.isSuccess && t("invitations.revoked")}
      </p>
    </section>
  );
}

type InviteProps = { scope: Scope; names: Names; choices?: Choices; pending?: Invitation[]; onCreated: (row: Invitation) => Promise<void> };

function CreateInvitation(props: InviteProps) {
  const { t } = useTranslation("settings");
  const [open, setOpen] = useState(false);
  // Known before the dialog opens, and asked again until it is: once made, the link goes to whatever address was typed.
  const mails = useQuery(orpc.workspace.invitationEmail.queryOptions({ retry: false, refetchInterval: (query) => (query.state.data ? false : 5000) })).data
    ?.offered;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button disabled={!props.pending || mails === undefined}>{t("invitations.invite")}</Button>
      </DialogTrigger>
      {open && <InviteForm {...props} mails={!!mails} />}
    </Dialog>
  );
}

const selectClass = "h-11 w-full rounded-md border border-input bg-surface px-3 text-sm";
const roleOf = (value: string): Role => (value === "manager" || value === "reader" ? value : "member");

const ROLE_CHOICES = ["manager", "member", "reader"] as const;

/** The role to give, one choice with its one line of what it allows. */
function RoleChoice({ name, value, disabled, onChange }: { name: string; value: Role; disabled: boolean; onChange: (role: Role) => void }) {
  const { t } = useTranslation("settings");
  return (
    <fieldset className="space-y-2" disabled={disabled}>
      <legend className="mb-2 text-sm font-medium">{t("roleChoice.legend")}</legend>
      {ROLE_CHOICES.map((role) => (
        <label key={role} className="flex min-h-11 items-start gap-3 rounded-md border border-input px-3 py-2">
          <input
            type="radio"
            name={name}
            value={role}
            checked={value === role}
            onChange={() => onChange(role)}
            className="mt-1 size-4 accent-[var(--accent)]"
          />
          <span className="grid">
            <span className="text-sm font-medium">{t(`roleChoice.${role}`)}</span>
            <span className="text-sm text-muted">{t(`roleChoice.${role}Help`)}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function InviteForm({ scope, names, choices, pending, onCreated, mails }: InviteProps & { mails: boolean }) {
  const { t } = useTranslation(["settings", "common"]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  // With several workspaces to choose from: each one's role, or none; this one's preselected.
  const [roles, setRoles] = useState<Record<string, Role | undefined>>({ [scope.workspaceId]: "member" });
  const picked = (choices ?? []).flatMap(({ workspaceId }) => (roles[workspaceId] ? [{ workspaceId, role: roles[workspaceId] }] : []));
  // `id`: the invitation this workspace's pending list shows, for an invitation to it alone; one to several stays shown.
  const [issued, setIssued] = useState<{ id?: string; link: string; email: string; emailed: Emailed }>();
  const [copied, setCopied] = useState<"copied" | "manual">();
  const field = useRef<HTMLInputElement>(null);
  const invite = useMutation({
    mutationFn: async () => {
      // The token lives only in this open dialog. The mutation cache receives no invitation link.
      const address = email.trim().toLowerCase();
      const link = (token: string) => window.location.origin + "/invitation#" + token;
      if (!choices) {
        const { id, token, expiresAt, emailed } = await api.workspace.invite({ ...scope, email, role });
        await onCreated({ id, expiresAt, email: address, role });
        return setIssued({ id, email: address, link: link(token), emailed });
      }
      const { token, expiresAt, invitations, emailed } = await api.organization.invite({ email, workspaces: picked });
      const here = invitations.find((row) => row.workspaceId === scope.workspaceId);
      if (here) await onCreated({ id: here.id, expiresAt, email: address, role: roles[scope.workspaceId]! });
      setIssued({ id: invitations.length === 1 ? here?.id : undefined, email: address, link: link(token), emailed });
    },
  });

  const available = !!issued && (!pending || !issued.id || pending.some((row) => row.id === issued.id));
  // At the same place in both dialogs, so the one live region is there, empty, before it says the e-mail went. Empty, it takes no room.
  const sent = (
    <p role="status" className="text-sm wrap-anywhere empty:absolute">
      {available && issued.emailed === "sent" && t("invitations.sent", { email: issued.email })}
    </p>
  );
  if (issued) {
    return (
      <DialogContent>
        <DialogTitle>{t("invitations.linkTitle")}</DialogTitle>
        {sent}
        <DialogDescription className="wrap-anywhere">
          {available && issued.emailed !== "off" && `${t(`invitations.byHand.${issued.emailed}`)} `}
          {available ? t("invitations.handoff", { email: issued.email }) : t("invitations.unavailable")}
        </DialogDescription>
        {available && (
          <>
            <FormField htmlFor="invitation-link" label={t("invitations.linkLabel")}>
              <Input id="invitation-link" ref={field} readOnly value={issued.link} onFocus={(event) => event.target.select()} />
            </FormField>
            <p role="status" className="text-sm text-muted">
              {copied && t(`invitations.${copied}`)}
            </p>
          </>
        )}
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button variant="outline">{t("invitations.done")}</Button>
          </DialogClose>
          {available && (
            <Button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(issued.link);
                  setCopied("copied");
                } catch {
                  field.current?.focus();
                  field.current?.select();
                  setCopied("manual");
                }
              }}
            >
              {t("invitations.copy")}
            </Button>
          )}
        </div>
      </DialogContent>
    );
  }

  return (
    <DialogContent
      onEscapeKeyDown={(event) => {
        if (invite.isPending) event.preventDefault();
      }}
      onInteractOutside={(event) => {
        if (invite.isPending) event.preventDefault();
      }}
    >
      <DialogTitle>{t("invitations.invite")}</DialogTitle>
      {sent}
      <DialogDescription className="wrap-anywhere">
        {t(choices ? "invitations.instructionsSeveral" : names.organizationName ? "invitations.instructions" : "invitations.instructionsHere", names)}
        {mails && ` ${t("invitations.mailedBefore")}`}
      </DialogDescription>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          invite.mutate();
        }}
      >
        <FormField htmlFor="invite-email" label={t("invitations.email")}>
          <Input
            id="invite-email"
            type="email"
            autoComplete="off"
            maxLength={254}
            required
            value={email}
            disabled={invite.isPending}
            onChange={(event) => setEmail(event.target.value)}
          />
        </FormField>
        {choices ? (
          <fieldset className="space-y-3">
            <legend className="mb-2 text-sm font-medium">{t("invitations.workspaces")}</legend>
            {choices.map(({ workspaceId, name }) => (
              <FormField key={workspaceId} htmlFor={`invite-role-${workspaceId}`} label={name}>
                <select
                  id={`invite-role-${workspaceId}`}
                  className={selectClass}
                  value={roles[workspaceId] ?? ""}
                  disabled={invite.isPending}
                  onChange={(event) => setRoles({ ...roles, [workspaceId]: event.target.value ? roleOf(event.target.value) : undefined })}
                >
                  <option value="">{t("invitations.notInvited")}</option>
                  <option value="member">{t("people.role.member")}</option>
                  <option value="manager">{t("people.role.manager")}</option>
                  <option value="reader">{t("people.role.reader")}</option>
                </select>
              </FormField>
            ))}
            {!picked.length && <p className="text-sm text-muted">{t("invitations.pickOne")}</p>}
          </fieldset>
        ) : (
          <RoleChoice name="invite-role" value={role} disabled={invite.isPending} onChange={setRole} />
        )}
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button type="button" variant="outline">
              {t(invite.isPending ? "invitations.discard" : "common:actions.cancel")}
            </Button>
          </DialogClose>
          <SaveButton mutation={invite} errorText={t("invitations.createFailed")} disabled={choices && !picked.length}>
            {t(mails ? "invitations.createAndSend" : "invitations.create")}
          </SaveButton>
        </div>
      </form>
    </DialogContent>
  );
}
