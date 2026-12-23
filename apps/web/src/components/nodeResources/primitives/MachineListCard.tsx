import type { ReactNode } from "react";

/** One card whose header holds the list tabs and the open list's own controls. */
export function MachineListCard({
  tabs,
  actions,
  children,
}: {
  readonly tabs: ReactNode;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col overflow-hidden rounded-xl border bg-card">
      <header className="flex min-w-0 flex-wrap items-center gap-2 border-b px-3 py-2">
        {tabs}
        {actions === undefined ? null : (
          <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
            {actions}
          </div>
        )}
      </header>
      {children}
    </section>
  );
}
