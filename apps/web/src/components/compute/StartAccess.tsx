import {
  type ComputeAccessChoice,
  computeAccessDetail,
  computeAccessDraft,
  computeAccessDurations,
  computeAccessFolders,
  computeAccessLabel,
  computeAccessOf,
} from "@t3tools/client-runtime/state/compute-start-access";
import { computePlaceReason } from "@t3tools/client-runtime/state/compute-start";
import type { ComputeStartAccess, EnvironmentId, RuntimeMode } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { MonitorIcon } from "lucide-react";
import { type ComponentProps, useState } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "~/composerDraftStore";
import { useSandboxHostName } from "~/state/compute";
import { ComposerControl } from "../chat/ComposerControl";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ComposerContextLabel } from "../ComposerContextLabel";
import { Button } from "../ui/button";
import { Dialog, DialogPopup } from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { MachineAccessFields } from "./MachineAccessFields";
import { DurationField, SandboxView } from "./SandboxView";

export interface DraftAccess {
  readonly choice: ComputeAccessChoice;
  readonly runtimeMode: RuntimeMode;
}

const PanelControl = (props: ComponentProps<typeof ThreadDetailsControl>) => (
  <ThreadDetailsControl {...props} className="w-full min-w-0" />
);
const StripControl = (props: ComponentProps<typeof ComposerControl>) => (
  <ComposerControl {...props} size="xs" className="min-w-0" />
);

/** The machine a new thread is given at its start. None until a person gives one. */
export function StartAccessControl({
  environmentId,
  draftTarget,
  choice,
  runtimeMode,
  panel = false,
}: DraftAccess & {
  readonly environmentId: EnvironmentId;
  readonly draftTarget: ComposerThreadTarget;
  /** A row of the thread details, not a chip under the message box. */
  readonly panel?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const hostName = useSandboxHostName(environmentId);
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const [open, setOpen] = useState(false);
  const { chosen, machines, problem } = choice;
  const nameOf = (id: EnvironmentId) =>
    machines.find((machine) => machine.environmentId === id)?.name ?? hostName(id);
  const label = computeAccessLabel(
    choice,
    chosen ? nameOf(chosen.environmentId) : "",
    runtimeMode,
    m,
  );
  const detail = computeAccessDetail(choice, m);
  const choose = (machineAccess: ComputeStartAccess | null) => {
    setDraftThreadContext(draftTarget, { machineAccess });
    setOpen(false);
  };
  const Control = panel ? PanelControl : StripControl;
  return (
    <>
      <SharedTooltipTrigger
        onlyWhenTruncated={detail.length === 0}
        render={<span className={panel ? "flex min-w-0" : "inline-flex min-w-0"} />}
        label={
          detail.length > 0 ? (
            <span className="flex flex-col">
              {[label, ...detail].map((line) => (
                <span key={line} className="wrap-anywhere">
                  {line}
                </span>
              ))}
            </span>
          ) : (
            label
          )
        }
      >
        <Control
          aria-haspopup="dialog"
          aria-label={[label, ...detail].join(", ")}
          disabled={problem !== undefined && !chosen}
          onClick={() => setOpen(true)}
          data-composer-context-control
        >
          <MonitorIcon className={panel ? "size-4 shrink-0" : "size-3 shrink-0"} aria-hidden />
          {panel ? (
            <span className="min-w-0 truncate">{label}</span>
          ) : (
            <ComposerContextLabel>{label}</ComposerContextLabel>
          )}
        </Control>
      </SharedTooltipTrigger>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-lg">
          {problem === undefined && machines.length > 0 ? (
            <StartAccessForm choice={choice} onChoose={choose} />
          ) : (
            <SandboxView
              title={gt`Machine access`}
              error={null}
              footer={
                <Button size="sm" onClick={() => choose(null)}>
                  <T>Start without access</T>
                </Button>
              }
            >
              <p>
                {typeof problem === "object" ? computePlaceReason(problem, runtimeMode, m) : label}
              </p>
            </SandboxView>
          )}
        </DialogPopup>
      </Dialog>
    </>
  );
}

function StartAccessForm({
  choice,
  onChoose,
}: {
  readonly choice: ComputeAccessChoice;
  readonly onChoose: (access: ComputeStartAccess | null) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(() => computeAccessDraft(choice));
  const { machines } = choice;
  const machine = machines.find(({ environmentId }) => environmentId === draft.environmentId);
  const access = machine ? computeAccessOf(choice, draft) : null;
  const items = machines.map(({ environmentId, name }) => ({ value: environmentId, label: name }));
  return (
    <SandboxView
      title={gt`Give this thread access`}
      description={<T>It starts with the thread, and the time counts from then.</T>}
      error={null}
      footer={
        <>
          {choice.chosen ? (
            <Button size="sm" variant="outline" onClick={() => onChoose(null)}>
              <T>Remove access</T>
            </Button>
          ) : null}
          <Button
            size="sm"
            variant={draft.level === "run" ? "destructive" : "default"}
            disabled={access === null}
            onClick={() => onChoose(access)}
          >
            {draft.level === "run" && machine
              ? gt`Allow commands on ${{ machine: machine.name }}`
              : gt`Give access`}
          </Button>
        </>
      }
    >
      <Select
        items={items}
        value={machine?.environmentId ?? null}
        onValueChange={(environmentId) => {
          // Folders are paths on one machine.
          if (environmentId !== null && environmentId !== draft.environmentId)
            setDraft({ ...draft, environmentId, folders: null });
        }}
      >
        <SelectTrigger size="sm" aria-label={gt`Access to`}>
          <SelectValue placeholder={gt`Choose a machine`} />
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <MachineAccessFields
        machine={machine?.name ?? ""}
        level={draft.level}
        onChange={(level) => setDraft({ ...draft, level })}
      />
      <label className="flex flex-col gap-1.5">
        <T>Folders with their full path, one a line</T>
        <Textarea
          size="sm"
          rows={3}
          spellCheck={false}
          value={computeAccessFolders(choice, draft)}
          onChange={(event) => setDraft({ ...draft, folders: event.currentTarget.value })}
        />
      </label>
      <DurationField
        value={draft.durationMs / 1000}
        durations={computeAccessDurations(choice).map((duration) => duration / 1000)}
        onChange={(seconds) => setDraft({ ...draft, durationMs: seconds * 1000 })}
      />
    </SandboxView>
  );
}
