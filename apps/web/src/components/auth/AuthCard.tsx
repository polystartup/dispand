import { type ReactNode, useSyncExternalStore } from "react";
import { usePageTitle } from "../../lib/page-title.ts";
import { DispandWordmark } from "../shell/DispandWordmark.tsx";

export function AuthCard({ title, subtitle, children }: { title: string; subtitle: string; children: ReactNode }) {
  usePageTitle(title);
  return (
    <main className="grid min-h-dvh place-items-center px-4 py-10 short-auth:py-3">
      <div className="w-full max-w-[380px] motion-safe:animate-[pop_0.3s_ease-out]">
        <div className="mb-8 flex flex-col items-center text-center short-auth:mb-3">
          <DispandWordmark />
          <h1 className="mt-5 font-heading text-2xl font-semibold tracking-tight short-auth:text-xl">{title}</h1>
          <p className="mt-1.5 text-[15px] text-muted short-auth:mt-0.5 short-auth:text-sm">{subtitle}</p>
        </div>
        <div className="rounded-2xl bg-surface p-6 shadow-card short-auth:p-4">{children}</div>
      </div>
    </main>
  );
}

const input = "min-h-11 w-full rounded-xl border border-input bg-bg px-3.5 py-2.5 text-[15px] transition placeholder:text-faint focus:border-accent";

export function Field({ label, ...props }: { label: string } & React.ComponentProps<"input">) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[13px] font-medium text-muted short-auth:mb-0.5">{label}</span>
      <input {...props} className={input} />
    </label>
  );
}

// Nothing to subscribe to: the answer is false on the server and while hydrating, true after.
const unchanging = () => () => {};

/** `busyLabel`: said while the form's call runs, the button keeping its focus; the form then ignores a second press itself. */
export function SubmitButton({ busy, busyLabel, children }: { busy: boolean; busyLabel?: string; children: ReactNode }) {
  // The form submits through JS: before hydration, a click would post the page and lose the form.
  const hydrated = useSyncExternalStore(
    unchanging,
    () => true,
    () => false,
  );
  return (
    <button
      type="submit"
      disabled={!hydrated || (busy && !busyLabel)}
      aria-disabled={busyLabel ? busy : undefined}
      className="mt-2 min-h-11 w-full rounded-xl bg-accent py-2.5 text-[15px] font-medium text-accent-foreground transition hover:brightness-110 active:scale-[0.99] disabled:opacity-60 aria-disabled:opacity-60"
    >
      {(busy && busyLabel) || children}
    </button>
  );
}

// A stable callback ref: the error takes the focus once, as it appears.
const focusOnce = (element: HTMLElement | null) => element?.focus();

/** `id`, for the field it is about (`aria-describedby`); `focus` moves the focus to it. */
export function FormError({ message, id, focus }: { message: string | null; id?: string; focus?: boolean }) {
  return message ? (
    <p role="alert" id={id} ref={focus ? focusOnce : undefined} tabIndex={focus ? -1 : undefined} className="text-[13px] text-danger">
      {message}
    </p>
  ) : null;
}
