import type { ToolCallMessagePartComponent } from "@assistant-ui/react";
import type { ArtifactRef } from "@dispand/domain/messages/record-result.ts";
import { useQuery } from "@tanstack/react-query";
import { Code, Maximize2, Minimize2, Play } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { ArtifactFrame } from "../ArtifactFrame.tsx";

// A generated artifact in the chat. Nothing of its code is rendered as HTML before the owner
// clicks Run: a frame, even a script-less one, could still reach outside (docs/security/browser.md). After Run
// it runs in an opaque-origin `srcdoc` frame (Generative Frame), under the frame's own policy and
// the page's, which the frame inherits. Its bridge: no tools, prompts only into the draft, https
// links only after the owner confirms them.

export const ArtifactPart: ToolCallMessagePartComponent<Record<string, never>, ArtifactRef> = ({ result }) => {
  const { t } = useTranslation(["chat", "common"]);
  const format = useFormat();
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const expandButton = useRef<HTMLButtonElement>(null);
  const [showCode, setShowCode] = useState(false);
  const [failed, setFailed] = useState(false);
  const artifact = useQuery({
    ...orpc.artifacts.get.queryOptions({ input: { id: result?.artifactId ?? "" } }),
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
    </>
  );
  return (
    <section aria-label={result.title} className="flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-surface p-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <p className="break-words text-[15px] font-medium">{result.title}</p>
          <p className="text-muted">
            {result.format.toUpperCase()} · {format.size(result.size)}
          </p>
        </div>
        {!running && (
          <Button size="sm" onClick={() => setConfirming(true)}>
            <Play aria-hidden />
            {t("artifactRun")}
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
            {/* Not remembered: a reload shows the card again, and Run asks again. */}
            <Button
              onClick={() => {
                setConfirming(false);
                setRunning(true);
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
