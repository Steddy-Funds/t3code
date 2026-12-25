import {
  machinesToTell,
  machinesWithAnotherMailbox,
  type StuckMail,
} from "@t3tools/client-runtime/state/mailbox";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import {
  useCanChooseMailbox,
  useMailboxEnvironmentId,
  useMailboxMachines,
  useMailboxState,
  useStuckMail,
} from "~/state/mailbox";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { useStuckMailWords } from "../mailbox/StuckMailNotice";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function MailboxSettings() {
  const gt = useGT();
  const { id, title } = useSearchableSetting()("mailbox");
  const machines = useMailboxMachines();
  const chosen = useMailboxEnvironmentId();
  const canChoose = useCanChooseMailbox();
  const mailbox = useMailboxState();
  const stuck = useStuckMail();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const connected = machines.filter((machine) => machine.connected);
  const writable = useEnvironmentsWithScope(connected, AuthSettingsWriteScope);
  const operable = useEnvironmentsWithScope(connected, AuthOrchestrationOperateScope);
  const [saving, setSaving] = useState(false);
  if (chosen === null || !canChoose) return null;

  const canChange = connected.some(
    ({ environmentId }) => writable.has(environmentId) && operable.has(environmentId),
  );
  const locked = canChange
    ? undefined
    : gt`This connection lacks permission to change settings on ${{
        environments: connected.map(({ label }) => label).join(", "),
      }}.`;
  const differing = machinesWithAnotherMailbox(connected, chosen);
  const items = machines.map(({ environmentId, label }) => ({ value: environmentId, label }));
  if (!items.some(({ value }) => value === chosen)) {
    const known = "name" in mailbox ? mailbox.name : null;
    items.unshift({ value: chosen, label: known ?? gt`A machine this app isn't connected to` });
  }
  const chosenLabel = items.find(({ value }) => value === chosen)?.label;

  const pickOnEveryMachine = async (environmentId: EnvironmentId) => {
    setSaving(true);
    const results = await Promise.all(
      machinesToTell(connected, environmentId).map(async (machine) => ({
        machine,
        result: await updateSettings({
          environmentId: machine.environmentId,
          input: { patch: { mailbox: { environmentId } } },
        }),
      })),
    );
    setSaving(false);
    const failed = results.filter(
      ({ result }) => result._tag === "Failure" && !isAtomCommandInterrupted(result),
    );
    if (failed.length === 0) return;
    toastManager.add({
      type: "error",
      title: gt`Could not change the mailbox on ${{
        machines: failed.map(({ machine }) => machine.label).join(", "),
      }}`,
    });
  };

  return (
    <SettingsSection id={id} title={title}>
      <SettingsRow
        title={<T>Mailbox machine</T>}
        managed={locked}
        control={
          <Select
            items={items}
            value={chosen}
            disabled={saving}
            onValueChange={(next) => {
              if (next !== null) void pickOnEveryMachine(next);
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-48" aria-label={gt`Mailbox machine`}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {items.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {differing.length > 0 ? (
        <SettingsRow
          title={gt`Mail from ${{
            machines: differing.map(({ label }) => label).join(", "),
          }} goes somewhere else`}
          managed={locked}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => void pickOnEveryMachine(chosen)}
            >
              {gt`Send it to ${{ machine: chosenLabel ?? "" }}`}
            </Button>
          }
        />
      ) : null}
      {stuck.map((entry) => (
        <StuckMailRow
          key={`${entry.environmentId}:${entry.mailbox}:${entry.reason}`}
          stuck={entry}
        />
      ))}
    </SettingsSection>
  );
}

function StuckMailRow({ stuck }: { stuck: StuckMail }) {
  const { what, why } = useStuckMailWords(stuck);
  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-2">
          <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
          {what}
        </span>
      }
      description={why}
    />
  );
}
