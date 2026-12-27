import { useThemeTokens, useWidget } from "generative-frame/react";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { approvedOnly } from "../lib/approved-code.ts";
import { exampleCalls, limitedCalls, type PageCall } from "../lib/page-calls.ts";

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

/** Adds `text` to the reader's draft, never sent for them; `focus` takes them to the message box. Undefined where they can't write. */
export const DraftPrompt = createContext<((text: string, focus?: boolean) => void) | undefined>(undefined);

/**
 * An agent's code, running alone in its frame: in the chat as soon as its reader clicks Run, or as
 * an approved page (`approved`), where only the scripts a person approved run. Its calls go to `onCall`, which
 * only a page in use has (it must keep its identity); anywhere else they get the examples in the code itself.
 * `closed`: a page with Dispand powers, whose exits are closed (`closed-exits.ts`): it opens no link and writes no prompt.
 */
export function ArtifactFrame({
  code,
  onFailed,
  expanded = false,
  approved = false,
  closed = false,
  onCall,
}: {
  code: string;
  onFailed: () => void;
  expanded?: boolean;
  approved?: boolean;
  closed?: boolean;
  onCall?: (call: PageCall) => Promise<unknown>;
}) {
  const { t } = useTranslation(["chat", "common"]);
  const prompt = useContext(DraftPrompt);
  const [link, setLink] = useState<string | null>(null);
  const tokens = useThemeTokens(undefined, THEME_SOURCES);
  // Self-contained either way: no CDN, no connections, no nested frames, no eval.
  const run = useMemo(() => (approved ? approvedOnly(code, closed) : { code, csp: { cdnOrigins: [] } }), [approved, closed, code]);
  // An approved page in use: its frame goes from edge to edge, under the app's bar.
  const fills = expanded && approved;
  const [paused, setPaused] = useState(false);
  const tooMuch = t("pageTooMuch");
  const calls = useMemo(() => limitedCalls(onCall ?? exampleCalls(code), tooMuch, setPaused), [onCall, code, tooMuch]);
  const { ref, widget } = useWidget({
    opaqueOrigin: true,
    tokens,
    csp: run.csp,
    // Inline the frame grows with its content up to 480 px, not counting a padding set on `body`. Expanded, the dialog
    // sizes it (below) through every window resize. So it scrolls whenever its content is taller, whatever the frame would decide.
    css: `html { overflow-y: auto !important; ${fills ? "overscroll-behavior: contain; " : ""}}`,
    ...(expanded ? {} : { maxHeight: 480 }),
    // A closed page's prompt is dropped, as its links are: no error that would show the page as broken.
    ...(closed ? { onPrompt: () => {} } : prompt ? { onPrompt: (text: string) => prompt(text) } : {}),
    onCallTool: calls,
    onOpenLink: (url) => {
      // The address the owner reads stays the one Open opens: a later request waits for the dialog to close.
      if (!closed && new URL(url).protocol === "https:") setLink((shown) => shown ?? url);
    },
    onError: ({ kind }) => {
      // What a page shows can hold markup its policy blocks (a cell with an image's address): the page itself works.
      if (!approved || (kind !== "csp" && kind !== "resource")) onFailed();
    },
  });
  useEffect(() => {
    // A frame runs its code once: a second effect run on the same frame must not write it again.
    if (!widget || widget.ended) return;
    widget.write(run.code);
    widget.end().then((end) => end.blank && onFailed(), onFailed);
  }, [widget, run, onFailed]);
  return (
    <>
      {paused && (
        <p role="status" className={cn("text-[13px] text-muted", fills && "px-4 py-2")}>
          {tooMuch}
        </p>
      )}
      {/* Expanded, the frame takes the dialog's height, over the one Generative Frame sets from the content. */}
      <div
        ref={ref}
        className={cn("min-w-0 bg-surface", !fills && "rounded-lg", expanded && "min-h-0 flex-1 [&_[data-generative-frame]]:h-full [&_iframe]:h-full!")}
      />
      <Dialog open={link !== null} onOpenChange={(open) => !open && setLink(null)}>
        <DialogContent>
          <DialogTitle>{t("artifactLinkTitle")}</DialogTitle>
          <DialogDescription>{t(approved ? "pageLinkText" : "artifactLinkText")}</DialogDescription>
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
