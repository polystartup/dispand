import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { Empty, List, Section } from "./parts.tsx";

/** Whether the person sees any connection: the account menu offers Connected apps only then. */
export function useHasConnections() {
  const { data } = useQuery(orpc.connectedApps.list.queryOptions({ staleTime: 60_000 }));
  return !!data && (data.mine.length > 0 || (data.others?.length ?? 0) > 0);
}

type Connection = { grantId: string; label: string; workspaceName: string; connectedAt: Date; lastUsedAt: Date | null; person?: string };

/**
 * Settings › Connected apps: the AI apps a person connected, in every workspace they open, and for
 * a manager the workspace's other connections, by person. Disconnect ends one at once.
 */
export function ConnectedApps() {
  const { t } = useTranslation("settings");
  const apps = useQuery(orpc.connectedApps.list.queryOptions());
  if (apps.error && !apps.data) {
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("connectedApps.loadFailed")}
      </p>
    );
  }
  if (!apps.data) return <p role="status">{t("loading")}</p>;
  const { mine, others } = apps.data;
  return (
    <div className="space-y-8">
      {mine.length === 0 ? (
        <Empty title={t("connectedApps.emptyTitle")} text={t("connectedApps.emptyText")}>
          {null}
        </Empty>
      ) : (
        <List>
          {mine.map((c) => (
            <Row key={c.grantId} connection={c} />
          ))}
        </List>
      )}
      {others && others.length > 0 && (
        <Section id="connected-apps-others" title={t("connectedApps.others")}>
          <List>
            {others.map((c) => (
              <Row key={c.grantId} connection={{ ...c, workspaceName: "" }} />
            ))}
          </List>
        </Section>
      )}
    </div>
  );
}

function Row({ connection: c }: Readonly<{ connection: Connection }>) {
  const { t } = useTranslation("settings");
  const { date } = useFormat();
  const used = c.lastUsedAt ? t("connectedApps.lastUsed", { date: date(c.lastUsedAt) }) : t("connectedApps.notUsed");
  const line = c.person
    ? t("connectedApps.otherRow", { person: c.person, client: c.label, connected: date(c.connectedAt), used })
    : t("connectedApps.row", { client: c.label, workspace: c.workspaceName, connected: date(c.connectedAt), used });
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-4">
      <p className="min-w-0 flex-1 basis-56 break-words text-[15px]">{line}</p>
      <Disconnect connection={c} />
    </li>
  );
}

function Disconnect({ connection: c }: Readonly<{ connection: Connection }>) {
  const { t } = useTranslation(["settings", "common"]);
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const end = useMutation(
    orpc.connectedApps.disconnect.mutationOptions({
      onSuccess: async () => {
        setOpen(false);
        await queryClient.invalidateQueries({ queryKey: orpc.connectedApps.list.key() });
      },
    }),
  );
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (end.isPending) return;
        setOpen(next);
        end.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="outline" aria-label={t("connectedApps.disconnectNamed", { client: c.label, who: c.person ?? c.workspaceName })}>
          {t("connectedApps.disconnect")}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogTitle>{t("connectedApps.confirm", { client: c.label })}</DialogTitle>
        <DialogDescription>{t("connectedApps.effect")}</DialogDescription>
        <form
          className="flex justify-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!end.isPending) end.mutate({ grantId: c.grantId });
          }}
        >
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={end.isPending}>
              {t("common:actions.cancel")}
            </Button>
          </DialogClose>
          <SaveButton mutation={end} variant="destructive">
            {t("connectedApps.disconnect")}
          </SaveButton>
        </form>
      </DialogContent>
    </Dialog>
  );
}
