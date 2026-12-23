import type { ReactNode } from "react";

/** One card of the machines page: a heading row, then the section's rows. */
export function FleetSection({
  title,
  detail,
  actions,
  children,
}: {
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="@container/fleet flex min-w-0 flex-col rounded-xl border bg-card">
      <header className="flex min-h-11 min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b px-3.5 py-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        {detail}
        {actions === undefined ? null : (
          <div className="ms-auto flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
            {actions}
          </div>
        )}
      </header>
      {children}
    </section>
  );
}
