import type { ReactNode } from "react";

/** A cell of the Spending page's tables: a long name or model wraps; a table still too wide for a phone scrolls in its own box. */
export const cell = "border-b border-line px-3 py-2 text-left align-top [overflow-wrap:anywhere]";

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
      <table aria-label={label} aria-labelledby={labelledBy} className="w-full border-separate border-spacing-0 text-[14px]">
        <thead>
          <tr>
            {head.map((h) => (
              <th key={typeof h === "string" ? h : h.hidden} scope="col" className={`${cell} text-[13px] font-medium text-muted`}>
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
