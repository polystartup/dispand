import type { ToolCallMessagePartComponent } from "@assistant-ui/react";
import type { ArtifactRef } from "@dispand/domain/messages/record-result.ts";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useThemeTokens, useWidget } from "generative-frame/react";
import { Code, Maximize2, Minimize2, Play, Square } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { cn } from "@/lib/utils";

// A generated artifact in the chat. Nothing of its code is fetched or rendered as HTML before its reader has
// clicked Run on it once: a frame, even a script-less one, could still reach outside (docs/security/browser.md). From then
// on, until they click Stop, it runs by itself at each visit, once scrolled into view. It runs in an opaque-origin `srcdoc` frame (Generative Frame), under the frame's own policy and
// the page's, which the frame inherits. Its bridge: no tools, prompts only into the draft, https
// links only after the owner confirms them.

/** Puts an artifact's prompt in the composer's draft, which the owner still sends; absent where there is no composer. */
// Where the frame's theme tokens come from in the app's own (`styles/tokens.css`): the frame follows the light and dark theme, and each change is sent to it.
const THEME_SOURCES: Parameters<typeof useThemeTokens>[1] = {
  "--color-background": "--bg",
  "--color-surface": "--surface",
  "--color-surface-muted": "--surface-hover",
  "--color-text": "--fg",
  "--color-text-muted": "--muted",
  "--color-text-subtle": "--faint",
  "--color-border": "--line",
  "--color-border-strong": "--input",
  "--color-accent": "--accent",
  "--color-accent-text": "--accent-fg",
  "--color-danger": "--danger",
  "--font-sans": "--font",
};

export const DraftPrompt = createContext<((text: string) => void) | undefined>(undefined);

/** Whether the element has been in view; a browser that can't say shows it at once. */
function useSeen() {
  const ref = useRef<HTMLElement>(null);
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (seen || !ref.current) return;
    const observer = new IntersectionObserver((entries) => {
      // Once only: a frame unmounted on its way out would lose what its reader did in it.
      if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [seen]);
  return { ref, seen };
}

export const ArtifactPart: ToolCallMessagePartComponent<Record<string, never>, ArtifactRef> = ({ result }) => {
  const { t } = useTranslation(["chat", "common"]);
  const format = useFormat();
  const [confirming, setConfirming] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const expandButton = useRef<HTMLButtonElement>(null);
  const [showCode, setShowCode] = useState(false);
  const [failed, setFailed] = useState(false);
  const { ref, seen } = useSeen();
  const id = result?.artifactId ?? "";
  const client = useQueryClient();
  const asked = orpc.artifacts.consent.queryOptions({ input: { id } });
  // One at a time, so the last choice is the one kept.
  const scope = { id: `artifact-consent-${id}` };
  const save = useMutation({ ...orpc.artifacts.setConsent.mutationOptions(), scope });
  // A Stop from the last visit may still be on its way: asked before it is saved, the server would say Run.
  const saving = useIsMutating({ predicate: (mutation) => mutation.options.scope?.id === scope.id }) > 0;
  // Asked again at each visit, never from the last one's cache: it may have been stopped elsewhere since.
  const consent = useQuery({ ...asked, enabled: !!result && seen && !saving, staleTime: Infinity, gcTime: 0 });
  const running = seen && consent.data === true;
  // The server still lets it run: the button stays Stop, to try again without running it.
  const stopFailed = save.isError && !save.variables.given;
  const stops = running || stopFailed;
  // Here at once, whatever becomes of the save: what is stopped stops.
  const choose = async (given: boolean) => {
    setFailed(false);
    await client.cancelQueries({ queryKey: asked.queryKey });
    client.setQueryData(asked.queryKey, given);
    save.mutate({ id, given });
  };
  const artifact = useQuery({
    ...orpc.artifacts.get.queryOptions({ input: { id } }),
    enabled: !!result && (running || showCode),
    staleTime: Infinity,
  });
  // Expanding and collapsing mount a new frame, which reports its own failure.
  const expand = (next: boolean) => {
    setFailed(false);
    setExpanded(next);
  };
  if (!result) return null;
  const code = artifact.data?.code;
  // Shown on the card, and in the dialog while the artifact is expanded: where the person is looking.
  const problems = (
    <>
      {artifact.isError && (
        <p role="alert" className="text-danger">
          {t("artifactLoadFailed")}
        </p>
      )}
      {failed && (
        <p role="status" className="text-muted">
          {t("artifactFailed")}
        </p>
      )}
      {save.isError && (
        <p role="alert" className="text-danger">
          {t(stopFailed ? "artifactStopNotSaved" : "artifactNotSaved")}
        </p>
      )}
    </>
  );
  return (
    <section ref={ref} aria-label={result.title} className="flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-surface p-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <p className="break-words text-[15px] font-medium">{result.title}</p>
          <p className="text-muted">
            {result.format.toUpperCase()} · {format.size(result.size)}
          </p>
        </div>
        {/* One button for both, so it keeps the focus; none until its reader's choice is known (or can't be read). */}
        {(consent.isSuccess || consent.isError) && (
          <Button size="sm" variant={stops ? "outline" : "default"} onClick={() => (stops ? void choose(false) : setConfirming(true))}>
            {stops ? <Square aria-hidden /> : <Play aria-hidden />}
            {t(stops ? "artifactStop" : "artifactRun")}
          </Button>
        )}
        {running && (
          <Button ref={expandButton} size="sm" variant="outline" onClick={() => expand(true)}>
            <Maximize2 aria-hidden />
            {t("artifactExpand")}
          </Button>
        )}
        <Button size="sm" variant="outline" aria-expanded={showCode} onClick={() => setShowCode(!showCode)}>
          <Code aria-hidden />
          {t(showCode ? "artifactHideCode" : "artifactShowCode")}
        </Button>
      </div>
      {/* One frame at a time: expanding mounts a new one in the dialog, so the artifact's scripts start over. */}
      {running && !expanded && code !== undefined && <ArtifactFrame code={code} onFailed={() => setFailed(true)} />}
      {!expanded && problems}
      {/* Literal text: React writes it as a text node, so the markup creates no element. */}
      {showCode && code !== undefined && (
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-soft p-3 font-mono text-[12px]">{code}</pre>
      )}
      {/* Esc and the focus trap come from the dialog; the focus goes back to Expand by hand (no Trigger). Esc closes it only while the focus is outside the frame (a frame's keys are its own). */}
      <Dialog open={expanded} onOpenChange={expand}>
        <DialogContent
          className="flex h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-none flex-col gap-2 p-3 text-[13px]"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            expandButton.current?.focus();
          }}
        >
          <div className="flex items-center gap-3">
            {/* The agent wrote the title and the frame: the app's own words say so, outside the frame. */}
            <div className="min-w-0 flex-1">
              <DialogTitle className="truncate text-[15px]">{result.title}</DialogTitle>
              <DialogDescription className="text-[12px]">{t("artifactGenerated")}</DialogDescription>
            </div>
            <Button size="sm" variant="outline" onClick={() => expand(false)}>
              <Minimize2 aria-hidden />
              {t("artifactCollapse")}
            </Button>
          </div>
          {problems}
          {code !== undefined && <ArtifactFrame code={code} onFailed={() => setFailed(true)} expanded />}
        </DialogContent>
      </Dialog>
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogTitle>{t("artifactRunTitle")}</DialogTitle>
          <DialogDescription>{t("artifactRunWarning")}</DialogDescription>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              {t("common:actions.cancel")}
            </Button>
            <Button
              onClick={() => {
                setConfirming(false);
                void choose(true);
              }}
            >
              {t("artifactRun")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
};

function ArtifactFrame({ code, onFailed, expanded = false }: { code: string; onFailed: () => void; expanded?: boolean }) {
  const { t } = useTranslation(["chat", "common"]);
  const prompt = useContext(DraftPrompt);
  const [link, setLink] = useState<string | null>(null);
  const tokens = useThemeTokens(undefined, THEME_SOURCES);
  const { ref, widget } = useWidget({
    opaqueOrigin: true,
    tokens,
    // Self-contained: no CDN, no connections, no nested frames, no eval.
    csp: { cdnOrigins: [] },
    // Inline the frame grows with its content up to 480 px. Expanded, the dialog sizes it (below) through every
    // window resize, so the frame scrolls whenever its content is taller, whatever the frame would decide.
    ...(expanded ? { css: "html { overflow-y: auto !important; }" } : { maxHeight: 480 }),
    ...(prompt ? { onPrompt: prompt } : {}),
    onOpenLink: (url) => {
      // The address the owner reads stays the one Open opens: a later request waits for the dialog to close.
      if (new URL(url).protocol === "https:") setLink((shown) => shown ?? url);
    },
    onError: onFailed,
  });
  useEffect(() => {
    // A frame runs its code once: a second effect run on the same frame must not write it again.
    if (!widget || widget.ended) return;
    widget.write(code);
    widget.end().then((end) => end.blank && onFailed(), onFailed);
  }, [widget, code, onFailed]);
  return (
    <>
      {/* Expanded, the frame takes the dialog's height, over the one Generative Frame sets from the content. */}
      <div ref={ref} className={cn("min-w-0 rounded-lg bg-surface", expanded && "min-h-0 flex-1 [&_[data-generative-frame]]:h-full [&_iframe]:h-full!")} />
      <Dialog open={link !== null} onOpenChange={(open) => !open && setLink(null)}>
        <DialogContent>
          <DialogTitle>{t("artifactLinkTitle")}</DialogTitle>
          <DialogDescription>{t("artifactLinkText")}</DialogDescription>
          <p className="break-all font-mono text-[13px]">{link}</p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setLink(null)}>
              {t("common:actions.cancel")}
            </Button>
            <Button
              onClick={() => {
                window.open(link!, "_blank", "noopener,noreferrer");
                setLink(null);
              }}
            >
              {t("artifactOpen")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
