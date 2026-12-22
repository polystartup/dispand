import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

/** A cell of the Spending page's tables: a long name or model wraps; a table still too wide for a phone scrolls in its own box. */
export const cell = "px-2 py-2.5 text-left align-top [overflow-wrap:anywhere] sm:px-3";
/** A number's cell: never broken across lines ("100%", "1.2M"). */
export const numberCell = "px-2 py-2.5 text-left align-top whitespace-nowrap sm:px-3";

/** A table of the Spending page: every other row on a stripe, with no line between rows. */
export const table =
  "w-full border-separate border-spacing-0 text-[14px] [&_tbody>tr:nth-child(odd)>*]:bg-stripe [&_tbody>tr>*:first-child]:rounded-l-xl [&_tbody>tr>*:last-child]:rounded-r-xl";

/** A section of the Spending page, named by its heading. */
export function SpendingSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="rounded-2xl bg-surface px-5 py-4 shadow-card">
      <h2 id={id} className="mb-3 text-[17px] font-medium tracking-tight">
        {title}
      </h2>
      {children}
    </section>
  );
}

/** A table named `label` (or by the element `labelledBy`), with its column headings; one only screen readers read when `hidden`. */
export function SpendingTable({
  label,
  labelledBy,
  head,
  children,
}: {
  label?: string;
  labelledBy?: string;
  head: (string | { hidden: string })[];
  children: ReactNode;
}) {
  return (
    <div className="overflow-x-auto">
      <table aria-label={label} aria-labelledby={labelledBy} className={table}>
        <thead>
          <tr>
            {head.map((h) => (
              <th key={typeof h === "string" ? h : h.hidden} scope="col" className="px-2 py-2.5 text-left align-top text-[13px] font-medium text-muted sm:px-3">
                {typeof h === "string" ? h : <span className="sr-only">{h.hidden}</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

/**
 * A section of the Spending page that opens on demand: its title and a one-line brief of what it
 * holds ("$5 per Job · UTC"). Open from the start when the address names it (`#id`), as links do.
 */
export function SpendingFold({ id, title, brief, children }: { id: string; title: string; brief: ReactNode; children: ReactNode }) {
  return (
    <details
      id={id}
      open={typeof location !== "undefined" && location.hash === `#${id}` ? true : undefined}
      className="group rounded-2xl bg-surface shadow-card"
    >
      <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center justify-between gap-x-3 gap-y-1 px-5 py-3 [&::-webkit-details-marker]:hidden">
        <h2 className="text-[17px] font-medium tracking-tight">{title}</h2>
        <span className="flex items-center gap-2 text-[13px] text-muted">
          {brief}
          <ChevronRight size={14} aria-hidden className="transition group-open:rotate-90" />
        </span>
      </summary>
      <div className="space-y-6 px-5 pb-4">{children}</div>
    </details>
  );
}
