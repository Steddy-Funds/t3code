import { useAtomValue } from "@effect/atom-react";
import {
  computeProviderName,
  computeResourcesLabel,
  computeStartPriceLabel,
  formatMicros,
} from "@t3tools/client-runtime/state/compute";
import { computeDurationLabel } from "@t3tools/client-runtime/state/compute-choice";
import { computeNewSandboxProblem } from "@t3tools/client-runtime/state/compute-start";
import type {
  ComputeElsewherePlace,
  ComputeElsewherePlaces,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { computeEnvironment, elsewhereDialog, useSandboxHostName } from "~/state/compute";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import { Dialog, DialogPopup } from "../ui/dialog";
import { RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { Choice, SandboxChoice, SharedSandbox } from "./SandboxTargets";
import { SandboxView } from "./SandboxView";
import { useSandboxRequest } from "./useSandboxRequest";

const COMMAND_MAX_CHARS = 32_768;

export function ElsewhereDialogHost() {
  const request = useAtomValue(elsewhereDialog.atom);
  if (request === null) return null;
  const close = () => elsewhereDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <ElsewhereDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

/** Every place with what the server is asked for. */
const placesOf = ({ sandboxes, new: fresh, machines }: ComputeElsewherePlaces) => [
  ...sandboxes.map(({ target, shared }) => ({
    key: target.targetId as string,
    place: {
      kind: "sandbox",
      target: { targetId: target.targetId, generation: target.generation },
    } satisfies ComputeElsewherePlace,
    folder: null,
    shared: shared ? target : null,
  })),
  ...(fresh && !("problem" in fresh)
    ? [
        {
          key: "new",
          place: {
            kind: "new",
            adapterId: fresh.adapterId,
            product: fresh.product,
            maxCostMicros: fresh.maxCostMicros,
            ...(fresh.maxStartMicros && { maxStartMicros: fresh.maxStartMicros }),
          } satisfies ComputeElsewherePlace,
          folder: null,
          shared: null,
        },
      ]
    : []),
  ...machines.flatMap(({ environmentId, access }) =>
    access
      ? [
          {
            key: `machine:${environmentId}`,
            place: { kind: "machine", target: access.target } satisfies ComputeElsewherePlace,
            folder: access.folders[0] ?? null,
            shared: null,
          },
        ]
      : [],
  ),
];

/**
 * What is chosen before the person chooses. Never a shared sandbox, where other threads can read the
 * files, nor a machine in its place, where the command would run on none of them.
 */
const firstOf = (places: ReturnType<typeof placesOf>) =>
  places.find(({ place, shared }) => !shared && place.kind !== "machine") ??
  (places.some(({ shared }) => shared) ? undefined : places[0]);

function ElsewhereDialog({
  threadRef: { environmentId, threadId },
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    computeEnvironment.elsewherePlaces({ environmentId, input: { threadId } }),
  );
  const run = useAtomCommand(computeEnvironment.runElsewhere, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const [command, setCommand] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const places = query.data ? placesOf(query.data) : [];
  const chosen = places.find(({ key }) => key === picked) ?? firstOf(places);
  const ready = chosen !== undefined && command.trim() !== "" && !pending;
  const submit = () => {
    if (!ready) return;
    void send(
      run({ environmentId, input: { threadId, place: chosen.place, command: command.trim() } }),
      onClose,
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <SandboxView
          title={gt`Run a command in a sandbox`}
          description={<T>The thread stays where it is. The output appears in the conversation.</T>}
          error={error ?? query.error}
          footer={
            <>
              {query.error === null ? null : (
                <Button variant="outline" size="sm" onClick={query.refresh}>
                  <T>Try again</T>
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={onClose}>
                <T>Cancel</T>
              </Button>
              <Button size="sm" disabled={!ready} onClick={submit}>
                <T context="verb, run the command">Run</T>
              </Button>
            </>
          }
        >
          <Textarea
            aria-label={gt`Command`}
            autoFocus
            maxLength={COMMAND_MAX_CHARS}
            // oxlint-disable-next-line t3code/no-untranslated-copy -- example shell command
            placeholder="npm test"
            rows={1}
            spellCheck={false}
            value={command}
            onChange={(event) => setCommand(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              submit();
            }}
          />
          {query.data ? (
            <Places
              threadRef={{ environmentId, threadId }}
              places={query.data}
              value={chosen?.key}
              onChange={setPicked}
            />
          ) : query.error === null ? (
            <Spinner size="sm" />
          ) : null}
          {chosen?.shared ? <SharedSandbox target={chosen.shared} /> : null}
          {chosen === undefined ? null : (
            <p className="text-muted-foreground text-xs wrap-anywhere">
              {chosen.folder === null ? (
                <T>
                  It gets a copy of this thread’s files as they are now, except very large ones and
                  those that may hold credentials. The copy is deleted when the command ends, so
                  only its output is kept.
                </T>
              ) : (
                <T>
                  It runs in <Var>{chosen.folder}</Var> on that machine. This thread’s files aren’t
                  copied, and files it changes stay there.
                </T>
              )}
            </p>
          )}
        </SandboxView>
      </DialogPopup>
    </Dialog>
  );
}

function Places({
  threadRef,
  places: { sandboxes, new: fresh, machines },
  value,
  onChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly places: ComputeElsewherePlaces;
  readonly value: string | undefined;
  readonly onChange: (key: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const hostName = useSandboxHostName(threadRef.environmentId);
  const runtimeMode = useThreadShell(threadRef)?.runtimeMode ?? "full-access";
  const problem = fresh && "problem" in fresh ? fresh.problem : null;
  const none = sandboxes.length + machines.length === 0 && (!fresh || problem !== null);
  return (
    <>
      {none ? null : (
        <RadioGroup
          aria-label={gt`Where it runs`}
          value={value ?? ""}
          onValueChange={(next) => onChange(String(next))}
        >
          {sandboxes.map((option) => (
            <SandboxChoice key={option.target.targetId} option={option} hostName={hostName} />
          ))}
          {fresh && !("problem" in fresh) ? (
            <Choice
              value="new"
              name={gt`New sandbox`}
              cost={
                fresh.hourlyMicros === 0
                  ? { kind: "included" }
                  : { kind: "metered", hourlyMicros: fresh.hourlyMicros }
              }
            >
              <span className="text-muted-foreground text-xs wrap-anywhere">
                {computeProviderName(fresh.provider, m, fresh.name)} ·{" "}
                {computeResourcesLabel(fresh.resources, m)}
              </span>
              <span className="text-muted-foreground text-xs tabular-nums">
                {fresh.maxCostMicros === 0
                  ? gt`Runs for up to ${{ time: computeDurationLabel(fresh.ttlSeconds, m) }}`
                  : gt`Runs for up to ${{ time: computeDurationLabel(fresh.ttlSeconds, m) }} and costs at most ${{ price: formatMicros(fresh.maxCostMicros) }}`}
              </span>
              {fresh.maxStartMicros ? (
                <span className="text-muted-foreground text-xs">
                  {computeStartPriceLabel(fresh.maxStartMicros, m)}
                </span>
              ) : null}
            </Choice>
          ) : null}
          {machines.map(({ environmentId, name }) => (
            <Choice key={environmentId} value={`machine:${environmentId}`} name={<Var>{name}</Var>}>
              <span className="text-muted-foreground text-xs">
                <T>The machine itself, not a sandbox</T>
              </span>
            </Choice>
          ))}
        </RadioGroup>
      )}
      {problem ? (
        <p className="text-muted-foreground text-xs wrap-anywhere">
          {gt`No new sandbox: ${{ reason: computeNewSandboxProblem(problem, { machine: hostName(threadRef.environmentId), runtimeMode }, m) }}`}
        </p>
      ) : none ? (
        <p>
          <T>
            This thread has no access to a sandbox or another machine. An administrator can give it
            access.
          </T>
        </p>
      ) : null}
    </>
  );
}
