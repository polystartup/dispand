import type { ReactNode } from "react";

/** A form's fields for someone at View alone: read, never changed (`disabled`), with why above them; anyone else's as they are. */
export function ViewOnly({ locked, why, className, children }: { locked: boolean; why: string; className: string; children: ReactNode }) {
  return (
    <fieldset disabled={locked} className={`min-w-0 ${className}`}>
      {locked && <p className="text-[13px] text-muted">{why}</p>}
      {children}
    </fieldset>
  );
}
