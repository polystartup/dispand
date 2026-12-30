import { type ComponentProps, createContext, type RefObject, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { moveFocus } from "@/lib/move-focus";

/** What an open dialog gives the focus back to: what opened it, then what opened the dialog it was opened from. */
const Openers = createContext<HTMLElement[]>([]);
/** When the dialog last opened, and when the last press on the page began while it was there (`performance.now()`). */
const Times = createContext<RefObject<{ opened: number; pressed: number }>>({ current: { opened: -Infinity, pressed: -Infinity } });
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
  const times = useRef({ opened: -Infinity, pressed: -Infinity });
  // While rendering: once the dialog is in the page, one of its fields may have the focus already.
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open && typeof document !== "undefined") setOpeners([...opener(), ...(onPage.at(-1) ?? [])]);
  }
  // Before the event that opened it is over: an outside press it ends is read after.
  useLayoutEffect(() => {
    if (open) times.current.opened = performance.now();
  }, [open]);
  return (
    <Openers value={openers}>
      <Times value={times}>
        <DialogPrimitive.Root
          {...props}
          onOpenChange={(next) => {
            if (next) times.current.opened = performance.now();
            props.onOpenChange?.(next);
          }}
        />
      </Times>
    </Openers>
  );
}

export function FocusReturnContent({ onCloseAutoFocus, onPointerDownOutside, children, ...props }: ComponentProps<typeof DialogPrimitive.Content>) {
  const openers = useContext(Openers);
  const times = useContext(Times);
  return (
    <DialogPrimitive.Content
      {...props}
      onPointerDownOutside={(event) => {
        // A press that began while the dialog was closing (on what reopens it) ends after it opened again: it isn't one on the open dialog.
        if (times.current.pressed < times.current.opened) event.preventDefault();
        onPointerDownOutside?.(event);
      }}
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
  const times = useContext(Times);
  useEffect(() => {
    onPage.push(openers);
    return () => void onPage.splice(onPage.indexOf(openers), 1);
  }, [openers]);
  useEffect(() => {
    // Before Radix's own listener, which reads an outside press once it ends.
    const press = () => {
      times.current.pressed = performance.now();
    };
    document.addEventListener("pointerdown", press, true);
    return () => document.removeEventListener("pointerdown", press, true);
  }, [times]);
  return null;
}
