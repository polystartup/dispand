import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { List } from "./parts.tsx";

/**
 * Deleting one of the organization's workspaces, for its owner, where the install offers it
 * (`organization.workspaceDeletion`): never on an install of one workspace. Confirmed by typing its name; the
 * organization keeps one. Deleting the tab's own workspace moves the tab to another one of the organization.
 */
export function DeleteWorkspace() {
  const { t } = useTranslation("settings");
  const offered = useQuery(orpc.organization.workspaceDeletion.queryOptions());
  const directory = useQuery({ ...orpc.organization.directory.queryOptions(), enabled: !!offered.data?.offered });
  const [deleted, setDeleted] = useState<string>();
  if (!offered.data?.offered || !directory.data) return null;
  const spaces = directory.data.workspaces;
  return (
    <section aria-labelledby="delete-workspace" className="mt-8">
      <h2 id="delete-workspace" className="text-[17px] font-medium tracking-tight">
        {t("deleteWorkspace.title")}
      </h2>
      <p className="mb-3 text-[13px] text-muted">{t(spaces.length > 1 ? "deleteWorkspace.text" : "deleteWorkspace.last")}</p>
      {spaces.length > 1 && (
        <List>
          {spaces.map((w) => (
            <li key={w.workspaceId} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-4">
              <p className="min-w-0 flex-1 basis-40 break-words text-[15px] font-medium">{w.name}</p>
              <Confirm workspace={w} others={spaces.filter((o) => o.workspaceId !== w.workspaceId)} onDeleted={setDeleted} />
            </li>
          ))}
        </List>
      )}
      <p role="status" className="mt-3 text-sm text-muted">
        {deleted && t("deleteWorkspace.done", { name: deleted })}
      </p>
    </section>
  );
}

type Space = { workspaceId: string; name: string };

function Confirm({ workspace, others, onDeleted }: { workspace: Space; others: Space[]; onDeleted: (name: string) => void }) {
  const { t } = useTranslation(["settings", "common"]);
  const { current } = useWorkspaces();
  const router = useRouter();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  // On the mutation, not the call: the directory read again after it drops this row, and a call's callbacks with it.
  const remove = useMutation(
    orpc.organization.deleteWorkspace.mutationOptions({
      onSuccess: async () => {
        setOpen(false);
        onDeleted(workspace.name);
        // The tab's own workspace is gone: it goes on in another one of the organization.
        if (current?.workspaceId === workspace.workspaceId) await navigate({ to: "/", search: { w: others[0]!.workspaceId } });
        await router.invalidate();
      },
    }),
  );
  const matches = typed.trim() === workspace.name;
  const confirm = () => remove.mutate({ workspaceId: workspace.workspaceId, name: typed });
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (remove.isPending) return;
        setOpen(next);
        setTyped("");
        remove.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="outline" aria-label={t("deleteWorkspace.deleteNamed", { name: workspace.name })}>
          {t("deleteWorkspace.delete")}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogTitle>{t("deleteWorkspace.confirm", { name: workspace.name })}</DialogTitle>
        <DialogDescription>{t("deleteWorkspace.effect")}</DialogDescription>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (matches && !remove.isPending) confirm();
          }}
        >
          <label htmlFor="delete-workspace-name" className="text-[13px] text-muted">
            {t("deleteWorkspace.type", { name: workspace.name })}
          </label>
          <Input id="delete-workspace-name" value={typed} autoComplete="off" onChange={(e) => setTyped(e.target.value)} disabled={remove.isPending} />
          {remove.error && (
            <p role="alert" className="text-[13px] text-danger">
              {remove.error.message}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={remove.isPending}>
                {t("common:actions.cancel")}
              </Button>
            </DialogClose>
            <Button type="submit" variant="destructive" disabled={!matches || remove.isPending}>
              {remove.isPending ? t("deleteWorkspace.deleting") : t("deleteWorkspace.delete")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
