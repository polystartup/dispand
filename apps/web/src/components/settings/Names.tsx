import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";

const MAX = 120;

/**
 * The workspace's name, which its managers change, and the organization's, which its owner alone changes
 * (`workspace.rename`, `organization.rename`). Once saved, what shows the names is read again: the workspace
 * list (the root's guard), the managed workspaces and the organization's directory this page reads.
 */
export function Names({ workspaceName, organizationName, owner }: { workspaceName: string; organizationName: string; owner: boolean }) {
  const { t } = useTranslation("settings");
  const router = useRouter();
  const client = useQueryClient();
  const refresh = async () => {
    await client.invalidateQueries({ queryKey: orpc.workspace.managed.key() });
    await client.invalidateQueries({ queryKey: orpc.organization.directory.key() });
    await router.invalidate();
  };
  const workspace = useMutation(orpc.workspace.rename.mutationOptions({ onSuccess: refresh }));
  const organization = useMutation(orpc.organization.rename.mutationOptions({ onSuccess: refresh }));
  return (
    <section aria-labelledby="names" className="mb-8">
      <h2 id="names" className="text-[17px] font-medium tracking-tight">
        {t("names.title")}
      </h2>
      <div className="mt-3 flex flex-col gap-3 rounded-2xl bg-surface px-5 py-4 shadow-card">
        <NameForm id="workspace-name" label={t("names.workspace")} saved={workspaceName} save={workspace} />
        {owner && <NameForm id="organization-name" label={t("names.organization")} saved={organizationName} save={organization} />}
      </div>
    </section>
  );
}

type Save = { mutate: (input: { name: string }, options: { onSuccess: () => void }) => void; isPending: boolean; error: Error | null };

/** One name: its field, saved as typed once changed; the field follows the saved name otherwise. */
function NameForm({ id, label, saved, save }: { id: string; label: string; saved: string; save: Save }) {
  const { t } = useTranslation("settings");
  const [typed, setTyped] = useState<string>();
  const name = typed ?? saved;
  const changed = name.trim() !== "" && name.trim() !== saved;
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed) save.mutate({ name: name.trim() }, { onSuccess: () => setTyped(undefined) });
      }}
    >
      <label htmlFor={id} className="basis-full text-[13px] text-muted">
        {label}
      </label>
      <Input id={id} value={name} maxLength={MAX} onChange={(e) => setTyped(e.target.value)} className="w-72" />
      <Button type="submit" variant="outline" disabled={!changed || save.isPending}>
        {t("names.save")}
      </Button>
      {save.error && (
        <p role="alert" className="basis-full text-[13px] text-danger">
          {save.error.message}
        </p>
      )}
    </form>
  );
}
