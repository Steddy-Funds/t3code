import { useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  MAX_SNOOZE_LOG_ENTRIES,
  type ThreadSnoozeLogEntry,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";

import { orchestrationEnvironment } from "../state/orchestration";
import { formatEnvironmentQueryError } from "../state/query";

export interface EnvironmentSnoozeLogEntry extends ThreadSnoozeLogEntry {
  readonly environmentId: EnvironmentId;
}

interface SnoozeLogs {
  /** Newest first, across every environment asked for. */
  readonly entries: ReadonlyArray<EnvironmentSnoozeLogEntry>;
  readonly failure: Cause.Cause<unknown> | null;
  readonly isLoading: boolean;
}

const KEY_SEPARATOR = "\n";

const snoozeLogsAtom = Atom.family((environmentKey: string) =>
  Atom.make((get): SnoozeLogs => {
    const entries: EnvironmentSnoozeLogEntry[] = [];
    let failure: Cause.Cause<unknown> | null = null;
    let isLoading = false;
    const environmentIds = environmentKey ? environmentKey.split(KEY_SEPARATOR) : [];
    for (const id of environmentIds) {
      const environmentId = EnvironmentId.make(id);
      const result = get(
        orchestrationEnvironment.snoozeLog({
          environmentId,
          input: { limit: MAX_SNOOZE_LOG_ENTRIES },
        }),
      );
      isLoading ||= result.waiting;
      if (result._tag === "Failure") failure ??= result.cause;
      if (result._tag === "Success") {
        for (const entry of result.value.entries) entries.push({ ...entry, environmentId });
      }
    }
    return {
      entries: entries.toSorted((left, right) => right.snoozedAt.localeCompare(left.snoozedAt)),
      failure,
      isLoading,
    };
  }),
);

export function useSnoozeLogs(environmentIds: ReadonlyArray<EnvironmentId>) {
  const m = useMessages();
  const { failure, ...logs } = useAtomValue(
    snoozeLogsAtom(environmentIds.toSorted().join(KEY_SEPARATOR)),
  );
  return { ...logs, error: failure === null ? null : formatEnvironmentQueryError(failure, m) };
}
