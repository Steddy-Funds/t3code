import { formatGiB, formatPercent } from "@t3tools/client-runtime/state/machineFormat";
import type { EnvironmentId, MachineStatusSnapshot } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import type { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { Skeleton } from "~/components/ui/skeleton";
import { cn } from "~/lib/utils";

import { Unmeasured } from "../primitives/Unmeasured";
import { CrossMachineCores } from "./CrossMachineCores";

/**
 * One line from 56 rem up, two from 28 rem, three below that, so a row never scrolls sideways.
 * The cells keep one DOM order; only their grid places change.
 */
export const FLEET_ROW_GRID =
  "grid grid-cols-[1rem_minmax(0,1fr)_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 @md/fleet:grid-cols-[1rem_minmax(0,1fr)_minmax(0,1.3fr)_minmax(0,1fr)] @4xl/fleet:grid-cols-[1rem_minmax(5.5rem,8.5rem)_minmax(7rem,1.5fr)_12.5rem_minmax(9.5rem,1.2fr)_minmax(7rem,1.2fr)_7rem]";

const FLEET_ROW_CLASS = cn(
  FLEET_ROW_GRID,
  "w-full px-3.5 py-2 text-start text-xs data-stressed:bg-linear-to-r rtl:data-stressed:bg-linear-to-l data-stressed:from-(--machine-stress)/10 data-stressed:to-transparent data-stressed:to-60%",
);
const OPENS_CLASS = "hover:bg-accent focus-visible:bg-accent focus-visible:outline-none";

const ONE_LINE = "@4xl/fleet:col-auto @4xl/fleet:row-auto";
const PLACE = {
  icon: "col-start-1 row-start-1",
  name: "col-start-2 row-start-1",
  state: "col-start-2 row-start-2 @md/fleet:col-start-3 @md/fleet:row-start-1",
  cores: "col-start-2 row-start-3 @md/fleet:row-start-2",
  memory: "col-start-3 row-start-3 @md/fleet:row-start-2",
  consumer: "col-start-3 row-start-2 @md/fleet:col-start-4",
  burn: "col-start-3 row-start-1 @md/fleet:col-start-4",
} as const;

export interface BytePool {
  readonly usedBytes: number;
  readonly totalBytes: number;
  /** Its own rule tripped the verdict. */
  readonly tripped: boolean;
}

export type FleetCores =
  /** Five minutes per core, from a status stream. */
  | {
      readonly source: Atom.Atom<AsyncResult.AsyncResult<MachineStatusSnapshot, unknown>>;
      readonly tickMs: number;
    }
  /** The latest value only, for what keeps no history. */
  | { readonly used: number; readonly total: number };

export interface FleetRowProps {
  readonly icon: ReactNode;
  readonly name: string;
  /** What it is, under the name, where the icon doesn't say. */
  readonly kind?: string;
  readonly state: ReactNode;
  /** "stale" dims a row whose numbers are old or missing. */
  readonly tone: "ok" | "stressed" | "stale";
  /** No answer yet: cores and memory hold their place. */
  readonly loading: boolean;
  /** Null, here and below, is unmeasured. */
  readonly cores: FleetCores | null;
  readonly memory: BytePool | null;
  readonly vram: BytePool | null;
  readonly consumer: ReactNode;
  readonly burn: ReactNode;
  /** A machine's page, something else to open, or nothing. */
  readonly opens: EnvironmentId | (() => void) | null;
}

/** One thing that runs work: a machine, a machine behind a link, or a sandbox. */
export function FleetRow(props: FleetRowProps) {
  const { opens, tone, loading, cores, memory, vram } = props;
  const stressed = tone === "stressed";
  const row = {
    "data-stressed": stressed || undefined,
    className: cn(
      FLEET_ROW_CLASS,
      opens !== null && OPENS_CLASS,
      tone === "stale" && "text-muted-foreground",
    ),
  };
  const cells = (
    <>
      <span className={cn("flex", PLACE.icon, ONE_LINE)}>{props.icon}</span>
      <span dir="auto" className={cn("flex min-w-0 flex-col text-start", PLACE.name, ONE_LINE)}>
        <span className="truncate font-medium">{props.name}</span>
        {props.kind === undefined ? null : (
          <span className="truncate text-2xs text-muted-foreground">{props.kind}</span>
        )}
      </span>
      <span className={cn("flex min-w-0", PLACE.state, ONE_LINE)}>{props.state}</span>
      <span
        className={cn(
          "min-w-0",
          PLACE.cores,
          ONE_LINE,
          tone === "stale" && "opacity-50",
          // The canvas reads --primary from its own computed style.
          stressed && "[--primary:var(--machine-stress)]",
        )}
      >
        {cores === null ? (
          <Unmeasured />
        ) : "source" in cores ? (
          <CrossMachineCores
            source={cores.source}
            tickMs={cores.tickMs}
            placeholder={loading ? <Skeleton className="h-3.5" /> : null}
          />
        ) : (
          <CoresNow {...cores} />
        )}
      </span>
      <span className={cn("flex min-w-0 flex-col gap-1", PLACE.memory, ONE_LINE)}>
        {loading ? (
          <Skeleton className="h-2" />
        ) : memory === null && vram === null ? (
          <Unmeasured />
        ) : (
          <>
            {memory === null ? null : <MemoryPool {...memory} />}
            {vram === null ? null : <VramPool {...vram} />}
          </>
        )}
      </span>
      <span className={cn("flex min-w-0", PLACE.consumer, ONE_LINE)}>
        {props.consumer ?? <Unmeasured />}
      </span>
      <span
        className={cn(
          "flex min-w-0 items-center justify-end gap-2 tabular-nums",
          PLACE.burn,
          ONE_LINE,
        )}
      >
        {props.burn ?? <Unmeasured />}
      </span>
    </>
  );
  if (opens === null) return <li {...row}>{cells}</li>;
  return (
    <li>
      {typeof opens === "function" ? (
        <button type="button" onClick={opens} {...row}>
          {cells}
        </button>
      ) : (
        <Link to="/machines/$environmentId" params={{ environmentId: opens }} {...row}>
          {cells}
        </Link>
      )}
    </li>
  );
}

const POOL_CELLS = 20;

const poolPercent = ({ usedBytes, totalBytes }: BytePool) =>
  totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0;
const poolText = ({ usedBytes, totalBytes }: BytePool) =>
  `${formatGiB(usedBytes)}/${formatGiB(totalBytes)} G`;

function MemoryPool(pool: BytePool) {
  const gt = useGT();
  const percent = poolPercent(pool);
  const filled = Math.min(POOL_CELLS, Math.round((percent / 100) * POOL_CELLS));
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span
        role="img"
        aria-label={gt`${{ percent: formatPercent(percent) }} of memory used`}
        className="grid h-2 min-w-0 flex-1 grid-cols-20 gap-px"
      >
        {Array.from({ length: POOL_CELLS }, (_, index) => (
          <i
            key={index}
            className={cn(
              "block rounded-xs",
              index >= filled ? "bg-muted" : pool.tripped ? "bg-(--machine-stress)" : "bg-primary",
            )}
          />
        ))}
      </span>
      <Reading tripped={pool.tripped}>{poolText(pool)}</Reading>
    </span>
  );
}

function VramPool(pool: BytePool) {
  const gt = useGT();
  const percent = poolPercent(pool);
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
      <span className="shrink-0 text-2xs">VRAM</span>
      <ThinBar
        percent={percent}
        tripped={pool.tripped}
        label={gt`${{ percent: formatPercent(percent) }} of VRAM used`}
      />
      <Reading tripped={pool.tripped}>{poolText(pool)}</Reading>
    </span>
  );
}

function CoresNow({ used, total }: { readonly used: number; readonly total: number }) {
  const gt = useGT();
  const percent = total > 0 ? (used / total) * 100 : 0;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <ThinBar
        percent={percent}
        tripped={false}
        label={gt`${{ percent: formatPercent(percent) }} of cores used`}
      />
      <Reading tripped={false}>
        {gt({ context: "used of all processor cores; c is short for cores" })`${{
          used: Number(used.toFixed(1)),
        }}/${{ total: Number(total.toFixed(1)) }} c`}
      </Reading>
    </span>
  );
}

function ThinBar({
  percent,
  tripped,
  label,
}: {
  readonly percent: number;
  readonly tripped: boolean;
  readonly label: string;
}) {
  return (
    <span
      role="img"
      aria-label={label}
      className="h-0.75 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
    >
      <span
        className={cn(
          "block h-full rounded-full",
          tripped ? "bg-(--machine-stress)" : "bg-primary",
        )}
        style={{ width: `${Math.min(100, percent)}%` }}
      />
    </span>
  );
}

function Reading({ tripped, children }: { readonly tripped: boolean; readonly children: string }) {
  return (
    <span
      className={cn("shrink-0 font-mono text-2xs tabular-nums", tripped && "text-error-foreground")}
    >
      <bdi dir="ltr">{children}</bdi>
    </span>
  );
}
