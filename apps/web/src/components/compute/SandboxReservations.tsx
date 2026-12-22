import { useAtomValue } from "@effect/atom-react";
import {
  computeShortName,
  formatMicros,
  sameComputeTarget,
} from "@t3tools/client-runtime/state/compute";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeEligibility,
  ComputeHold,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { computeAdminAtom, computeEnvironment } from "~/state/compute";
import { useEnvironmentQuery, useEnvironmentQueryData } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { Button } from "../ui/button";
import { useSandboxRequest } from "./useSandboxRequest";

/** The running sandboxes the thread may use. The server lists only those that report now. */
export function useTargets({ environmentId, threadId }: ScopedThreadRef) {
  return useEnvironmentQuery(computeEnvironment.targets({ environmentId, input: { threadId } }));
}

const reserved = ({ holds = [] }: ComputeBindingStatus) =>
  holds.filter(({ kind, state }) => kind === "exclusive" && state !== "released");

/** Everything the thread has reserved, also a sandbox it left or may no longer use. */
export function Reservations({
  threadRef,
  status,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
}) {
  const here = status.binding?.target;
  const holds = reserved(status);
  const own = here && holds.find(({ target }) => sameComputeTarget(target, here));
  const others = holds.filter((hold) => hold !== own);
  return (
    <>
      {own ? <Reservation threadRef={threadRef} hold={own} name={undefined} /> : null}
      {others.length > 0 ? <ReservationList threadRef={threadRef} holds={others} /> : null}
    </>
  );
}

function ReservationList({
  threadRef,
  holds,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly holds: readonly ComputeHold[];
}) {
  const { environmentId } = threadRef;
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const targets = useTargets(threadRef);
  const inventory = useEnvironmentQueryData(
    admin ? computeEnvironment.inventory(environmentId) : null,
  );
  const known = [...(targets.data ?? []), ...(inventory?.items ?? [])];
  return holds.map((hold) => (
    <Reservation
      key={hold.holdId}
      threadRef={threadRef}
      hold={hold}
      name={known.find(({ target }) => sameComputeTarget(target, hold.target))?.target.name}
    />
  ));
}

function Reservation({
  threadRef: { environmentId, threadId },
  hold,
  name,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly hold: ComputeHold;
  readonly name: string | undefined;
}) {
  const gt = useGT();
  const format = useClientSettings((settings) => settings.timestampFormat);
  const release = useAtomCommand(computeEnvironment.release, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const until = formatDateTimeTimestamp(new Date(hold.expiresAtMs).toISOString(), format);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-3">
        <span className="min-w-0 flex-1">
          {name === undefined ? null : (
            <span className="block truncate font-medium">{computeShortName(name)}</span>
          )}
          {hold.reservedMicros > 0
            ? gt`Reserved until ${{ until }} for up to ${{ price: formatMicros(hold.reservedMicros) }}`
            : gt`Reserved until ${{ until }}`}
        </span>
        <Button
          variant="outline"
          size="xs"
          disabled={pending}
          onClick={() =>
            void send(release({ environmentId, input: { threadId, holdId: hold.holdId } }))
          }
        >
          <T context="verb, end a reservation">Release</T>
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      ) : null}
    </div>
  );
}

interface NotReservedProps {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
  readonly onReserve: (option: ComputeEligibility) => void;
}

/** The server runs nothing in a sandbox billed by the hour once its reservation is over. */
export function NotReserved(props: NotReservedProps) {
  const { status, binding } = props;
  const now = useNowMinuteMs();
  const covered = reserved(status).some(
    ({ target, expiresAtMs }) => expiresAtMs > now && sameComputeTarget(target, binding.target),
  );
  return binding.state === "bound" &&
    status.connection === "ready" &&
    (status.hourlyMicros ?? 0) > 0 &&
    !covered ? (
    <ReserveAgain {...props} />
  ) : null;
}

function ReserveAgain({ threadRef, binding, onReserve }: NotReservedProps) {
  const option = useTargets(threadRef).data?.find(({ target }) =>
    sameComputeTarget(target, binding.target),
  );
  // One that a parent reserved, or that T3 made for another thread, lets this one in as well.
  if (option === undefined || option.shared || option.reserved.cpuMillicores > 0) return null;
  return (
    <div className="flex items-center justify-between gap-3">
      <span role="status" className="min-w-0 text-warning-foreground">
        <T>The reservation is over, so messages don’t run here.</T>
      </span>
      <Button variant="outline" size="xs" onClick={() => onReserve(option)}>
        <T context="button that opens a step with the price">Reserve…</T>
      </Button>
    </div>
  );
}
