import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { ConfirmationField, useConfirmation } from "../settings/Confirmation.tsx";

/** For the organization's owner, on a held workspace, exported or not: it goes on here, once they confirm who they are. */
export function ReleaseWorkspace({ workspace }: { workspace: { workspaceId: string; name: string } }) {
  const { t } = useTranslation("settings");
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          {t("release.named", { workspace: workspace.name })}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogTitle>{t("release.title", { workspace: workspace.name })}</DialogTitle>
        <DialogDescription>{t("release.warning")}</DialogDescription>
        <ReleaseForm workspace={workspace} onReleased={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  );
}

function ReleaseForm({ workspace, onReleased }: { workspace: { workspaceId: string; name: string }; onReleased: () => void }) {
  const { t } = useTranslation(["settings", "common"]);
  const queryClient = useQueryClient();
  const confirmation = useConfirmation();
  const lift = useMutation(orpc.organization.releaseWorkspace.mutationOptions());
  const release = useMutation({
    mutationFn: async () => {
      await confirmation.confirm();
      await lift.mutateAsync({ workspaceId: workspace.workspaceId });
      onReleased();
      await queryClient.invalidateQueries();
    },
  });
  const control = "w-full sm:w-auto";
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (confirmation.ready && !release.isPending) release.mutate();
      }}
    >
      <ConfirmationField confirmation={confirmation} disabled={release.isPending} />
      {release.isError && (
        <p role="alert" className="text-[13px] text-danger">
          {refusal(release.error, t("release.failed"), ["CONFLICT", "FORBIDDEN", "NOT_FOUND", "TOO_MANY_REQUESTS"])}
        </p>
      )}
      <div className="flex flex-col gap-2 sm:flex-row-reverse sm:justify-start">
        <Button type="submit" className={control} disabled={release.isPending || !confirmation.ready}>
          {t("release.named", { workspace: workspace.name })}
        </Button>
        <DialogClose asChild>
          <Button type="button" variant="outline" className={control}>
            {t("common:actions.cancel")}
          </Button>
        </DialogClose>
      </div>
    </form>
  );
}
