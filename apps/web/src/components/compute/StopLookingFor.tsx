import { AuthSettingsWriteScope, type ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { useThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { useSandboxRequest } from "./useSandboxRequest";

/** The way on for a file that is refused only for a removed value, where that was no secret. */
export function StopLookingFor({
  threadRef,
  found,
  onDone,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly found: ReadonlyArray<{
    readonly savedValue?: string;
    readonly savedValueRetired?: boolean;
  }>;
  readonly onDone: () => void;
}) {
  const { environmentId } = threadRef;
  const gt = useGT();
  const projectId = useThreadShell(threadRef)?.projectId;
  const canChange = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const names = new Set(
    found.flatMap(({ savedValue, savedValueRetired }) =>
      savedValue && savedValueRetired ? [savedValue] : [],
    ),
  );
  if (!projectId || !canChange || names.size === 0) return null;
  return (
    <div className="flex flex-col gap-1 text-xs">
      {[...names].map((name) => (
        <div key={name} className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-muted-foreground wrap-anywhere">
            {gt`If ${{ name }} wasn’t a secret, T3 Code can stop looking for it.`}
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={pending}
            aria-label={gt`Stop looking for ${{ name }}`}
            onClick={() =>
              void send(
                updateSettings({
                  environmentId,
                  input: { patch: { forgetSavedValues: { [projectId]: [name] } } },
                }),
                onDone,
              )
            }
          >
            <T>Stop looking for it</T>
          </Button>
        </div>
      ))}
      {error ? (
        <span role="alert" className="text-destructive">
          {error}
        </span>
      ) : null}
    </div>
  );
}
