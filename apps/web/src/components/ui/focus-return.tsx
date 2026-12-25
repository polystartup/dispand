import { type ComponentProps, createContext, useContext, useEffect, useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { moveFocus } from "@/lib/move-focus";

/** What an open dialog gives the focus back to: what opened it, then what opened the dialog it was opened from. */
const Openers = createContext<HTMLElement[]>([]);
/** Those of the dialogs on the page, the last opened last. */
const onPage: HTMLElement[][] = [];

/** The focused element; for a menu's item, which goes away with its menu, the menu's button. */
function opener() {
  let el = document.activeElement;
  for (let menu = el?.closest("[role=menu]"); menu; menu = el?.closest("[role=menu]")) el = document.getElementById(menu.getAttribute("aria-labelledby") ?? "");
  return el instanceof HTMLElement && el !== document.body ? [el] : [];
}

/** Radix's dialog, which gives the focus back only to a `Trigger`: this one also does to what had it when `open` was set. */
export function FocusReturnRoot(props: ComponentProps<typeof DialogPrimitive.Root>) {
  const open = props.open ?? false;
  const [wasOpen, setWasOpen] = useState(false);
  const [openers, setOpeners] = useState<HTMLElement[]>([]);
  // While rendering: once the dialog is in the page, one of its fields may have the focus already.
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open && typeof document !== "undefined") setOpeners([...opener(), ...(onPage.at(-1) ?? [])]);
  }
  return (
    <Openers value={openers}>
      <DialogPrimitive.Root {...props} />
    </Openers>
  );
}

export function FocusReturnContent({ onCloseAutoFocus, children, ...props }: ComponentProps<typeof DialogPrimitive.Content>) {
  const openers = useContext(Openers);
  return (
    <DialogPrimitive.Content
      {...props}
      onCloseAutoFocus={(event) => {
        onCloseAutoFocus?.(event);
        const back = openers.find((el) => el.isConnected);
        if (event.defaultPrevented || !back) return;
        event.preventDefault();
        // Not from where it went meanwhile: another dialog, a field the page focused.
        moveFocus(back);
      }}
    >
      <OnPage openers={openers} />
      {children}
    </DialogPrimitive.Content>
  );
}

/** Mounted only while its dialog is on the page. */
function OnPage({ openers }: { openers: HTMLElement[] }) {
  useEffect(() => {
    onPage.push(openers);
    return () => void onPage.splice(onPage.indexOf(openers), 1);
  }, [openers]);
  return null;
}
