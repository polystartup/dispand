import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Lock } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { visibleText } from "@dispand/domain/visible-text";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { SaveButton } from "@/components/ui/save";
import { orpc } from "../../lib/api.ts";

/** The plugin's instructions of an agent made from its template: read-only, folded to five lines until asked for whole. */
export function LockedInstructions({ plugin, text }: { plugin: string; text: string }) {
  const { t } = useTranslation("agents");
  const [whole, setWhole] = useState(false);
  const id = useId();
  // Folded by the lines it takes on this screen: the toggle shows whenever some of it is hidden.
  const box = useRef<HTMLParagraphElement>(null);
  const [clipped, setClipped] = useState(false);
  // Measured again as its size changes: a tab kept mounted while hidden measures nothing until it shows.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || whole) return;
    const measure = () => setClipped(el.scrollHeight > el.clientHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, whole]);
  return (
    <section aria-labelledby={id} className="space-y-1">
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <h3 id={id} className="font-medium text-fg">
          {t("editor.systemPrompt")}
        </h3>
        <span className="inline-flex items-center gap-1 text-muted">
          <Lock aria-hidden className="size-3.5" />
          <span aria-hidden>{t("template.theirs", { plugin: visibleText(plugin) })}</span>
          <span className="sr-only">{t("template.locked", { plugin: visibleText(plugin) })}</span>
        </span>
      </div>
      <p ref={box} className={`rounded-xl bg-stripe p-3 font-mono text-[13px] whitespace-pre-wrap ${whole ? "" : "line-clamp-5"}`}>
        {text}
      </p>
      {clipped || whole ? (
        <Button type="button" variant="ghost" onClick={() => setWhole(!whole)} aria-expanded={whole}>
          {whole ? t("template.fold") : t("template.showAll")}
        </Button>
      ) : null}
    </section>
  );
}

/**
 * On the page of an agent made from a plugin's template: that it is, that the plugin keeps it up to date, and what its person may
 * do: unlink it from the plugin (once its form holds nothing unsaved), or duplicate it.
 */
export function TemplateWell({
  agent,
  unsaved = false,
  onUnlinked,
}: {
  agent: { id: string; name: string; template: string | null; plugin: { name: string } | null };
  unsaved?: boolean;
  /** Once unlinked here and read again, with the plugin's name as shown. */
  onUnlinked?: (plugin: string) => void;
}) {
  const { t } = useTranslation("agents");
  if (!agent.template || !agent.plugin) return null;
  const plugin = visibleText(agent.plugin.name);
  return (
    <section aria-label={t("template.label")} className="mb-4 space-y-2 rounded-xl bg-stripe p-4 text-[14px]">
      <p>
        <Trans t={t} i18nKey="template.well" values={{ template: `${plugin}/${visibleText(agent.template)}`, plugin }} components={[<strong />]} />
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Unlink agent={agent} plugin={plugin} unsaved={unsaved} onUnlinked={onUnlinked} />
        <Duplicate agent={agent} />
      </div>
    </section>
  );
}

/** "Duplicate": New agent, from this agent, with nothing made until Create agent. */
export function Duplicate({ agent }: { agent: { id: string; builtIn?: string } }) {
  const { t } = useTranslation("agents");
  if (agent.builtIn === "assistant") return null;
  return (
    <Button asChild variant="outline">
      <Link to="/settings/agents/new" search={{ start: "existing", from: agent.id }}>
        {t("template.duplicate")}
      </Link>
    </Button>
  );
}

/** "Unlink from <plugin>", once confirmed: the agent keeps all it has, its instructions become its own, and the plugin's updates stop. */
function Unlink({
  agent,
  plugin,
  unsaved,
  onUnlinked,
}: {
  agent: { id: string; name: string };
  plugin: string;
  unsaved: boolean;
  onUnlinked?: (plugin: string) => void;
}) {
  const { t } = useTranslation("agents");
  const [open, setOpen] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const hintId = useId();
  const queryClient = useQueryClient();
  // On the mutation itself: read again, the well unmounts this button before a call's own callback would run.
  const unlink = useMutation(
    orpc.agents.unlink.mutationOptions({
      onSuccess: async () => {
        setOpen(false);
        await queryClient.invalidateQueries({ queryKey: orpc.agents.key() });
        onUnlinked?.(plugin);
      },
    }),
  );
  const name = visibleText(agent.name);
  return (
    <Dialog open={open} onOpenChange={(next) => !unlink.isPending && (unlink.reset(), setOpen(next))}>
      {unsaved && (
        <p id={hintId} className="text-[13px] text-muted">
          {t("copy.saveFirst")}
        </p>
      )}
      <DialogTrigger asChild>
        <Button type="button" variant="outline" disabled={unsaved} aria-describedby={unsaved ? hintId : undefined}>
          {t("template.unlink", { plugin })}
        </Button>
      </DialogTrigger>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          title.current?.focus();
        }}
      >
        <DialogTitle ref={title} tabIndex={-1} className="wrap-anywhere outline-none">
          {t("template.unlinkTitle", { agent: name, plugin })}
        </DialogTitle>
        <DialogDescription>{t("template.unlinkText", { agent: name, plugin })}</DialogDescription>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={unlink.isPending} onClick={() => setOpen(false)}>
            {t("template.keepLinked")}
          </Button>
          <SaveButton mutation={unlink} type="button" errorText={t("template.unlinkFailed")} onClick={() => unlink.mutate({ id: agent.id })}>
            {t("template.unlink", { plugin })}
          </SaveButton>
        </div>
      </DialogContent>
    </Dialog>
  );
}
