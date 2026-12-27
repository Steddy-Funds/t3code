import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  machinesToTell,
  machinesWithAnotherMailbox,
  type StuckMail,
} from "@t3tools/client-runtime/state/mailbox";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { threadTitleMatchesQuery } from "@t3tools/client-runtime/state/thread-search";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, MessageSquareIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { mailDeviceSettingsAtom } from "~/mailboxDevices";
import { canShowMailPushSetting, type MailPushEnvironment } from "~/mailboxPush";
import {
  useDelegatedUnderParent,
  useDestinationThreadShells,
  useQuietThreadShellSelector,
} from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import {
  useCanChooseMailbox,
  useMailboxEnvironmentId,
  useMailboxMachines,
  useMailboxState,
  useStuckMail,
} from "~/state/mailbox";
import { useThreadSearch } from "~/state/queries";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentsWithScope } from "~/state/session";
import { threadFamilies } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";

import { MailDeviceSettings } from "../mailbox/MailDeviceSettings";
import { MailPushSetting } from "../mailbox/MailPushSetting";
import { useStuckMailWords } from "../mailbox/StuckMailNotice";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const LISTED_THREADS = 50;
const NONE_VALUE = "__none__";
type ScreenerChoice = ThreadId | typeof NONE_VALUE;

const shellTitle = (shell: EnvironmentThreadShell | null) => shell?.title.trim() || null;

export function MailboxSettings({
  pushEnv,
}: {
  readonly pushEnv?: MailPushEnvironment;
} = {}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { id, title } = searchableSetting("mailbox");
  const screenerSetting = searchableSetting("mailbox-screener");
  const notifySetting = searchableSetting("mailbox-notify");
  const deviceSetting = searchableSetting("mailbox-devices");
  const deviceSettings = useAtomValue(mailDeviceSettingsAtom);
  const machines = useMailboxMachines();
  const chosen = useMailboxEnvironmentId();
  const canChoose = useCanChooseMailbox();
  const mailbox = useMailboxState();
  const stuck = useStuckMail();
  const chosenEnvironment = useEnvironment(chosen);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const connected = machines.filter((machine) => machine.connected);
  const writable = useEnvironmentsWithScope(connected, AuthSettingsWriteScope);
  const operable = useEnvironmentsWithScope(connected, AuthOrchestrationOperateScope);
  const [savingMailbox, setSavingMailbox] = useState(false);
  const [savingScreener, setSavingScreener] = useState(false);
  if (chosen === null) return null;

  const mailboxMachine = machines.find(({ environmentId }) => environmentId === chosen) ?? null;
  const canScreen = mailboxMachine?.canScreen === true;
  const canNotify = mailboxMachine?.canPush === true && canShowMailPushSetting(pushEnv);
  const differing = machinesWithAnotherMailbox(connected, chosen);
  if (
    !canChoose &&
    !canScreen &&
    !canNotify &&
    !deviceSettings &&
    differing.length === 0 &&
    stuck.length === 0
  ) {
    return null;
  }

  const canChange = connected.some(
    ({ environmentId }) => writable.has(environmentId) && operable.has(environmentId),
  );
  const locked = canChange
    ? undefined
    : gt`This connection lacks permission to change settings on ${{
        environments: connected.map(({ label }) => label).join(", "),
      }}.`;
  const items = machines.map(({ environmentId, label }) => ({ value: environmentId, label }));
  if (!items.some(({ value }) => value === chosen)) {
    const known = "name" in mailbox ? mailbox.name : null;
    items.unshift({ value: chosen, label: known ?? gt`A machine this app isn't connected to` });
  }
  const chosenLabel = items.find(({ value }) => value === chosen)?.label;
  const screenerThreadId = mailboxMachine?.settings.screenerThreadId ?? null;
  const managedPolicy = chosenEnvironment?.serverConfig?.managedPolicy;
  const screenerManaged =
    managedPolicy !== undefined &&
    (isManagedSettingPath(managedPolicy, "mailbox") ||
      isManagedSettingPath(managedPolicy, "mailbox.screenerThreadId"))
      ? gt`Managed by ${{ organization: managedPolicy.organization }}.`
      : undefined;
  const screenerLocked =
    screenerManaged ??
    (!mailboxMachine?.connected
      ? gt`The mailbox machine can't be reached.`
      : !writable.has(chosen) || !operable.has(chosen)
        ? gt`This connection lacks permission to change settings on ${{
            environments: mailboxMachine.label,
          }}.`
        : undefined);

  const pickOnEveryMachine = async (environmentId: EnvironmentId) => {
    setSavingMailbox(true);
    const results = await Promise.all(
      machinesToTell(connected, environmentId).map(async (machine) => ({
        machine,
        result: await updateSettings({
          environmentId: machine.environmentId,
          input: { patch: { mailbox: { environmentId } } },
        }),
      })),
    );
    setSavingMailbox(false);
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

  const pickScreener = async (next: ThreadId | null) => {
    setSavingScreener(true);
    const result = await updateSettings({
      environmentId: chosen,
      input: { patch: { mailbox: { screenerThreadId: next } } },
    });
    setSavingScreener(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not change who screens mail`,
      });
    }
  };

  return (
    <SettingsSection id={id} title={title}>
      {canChoose ? (
        <SettingsRow
          title={<T>Mailbox machine</T>}
          managed={locked}
          control={
            <Select
              items={items}
              value={chosen}
              disabled={savingMailbox}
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
      ) : null}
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
              disabled={savingMailbox}
              onClick={() => void pickOnEveryMachine(chosen)}
            >
              {gt`Send it to ${{ machine: chosenLabel ?? "" }}`}
            </Button>
          }
        />
      ) : null}
      {canScreen ? (
        <SettingsRow
          {...screenerSetting}
          description={<T>Checks new mail against your rules before it reaches you.</T>}
          managed={screenerLocked}
          control={
            <ScreenerThreadPicker
              key={chosen}
              environmentId={chosen}
              connected={mailboxMachine?.connected === true}
              threadId={screenerThreadId}
              disabled={savingMailbox || savingScreener || screenerLocked !== undefined}
              onSelect={(next) => {
                void pickScreener(next);
              }}
            />
          }
        />
      ) : null}
      {deviceSettings ? (
        <MailDeviceSettings
          key={deviceSettings.environmentId}
          {...deviceSetting}
          {...deviceSettings}
        />
      ) : null}
      {canNotify ? (
        <MailPushSetting
          {...notifySetting}
          existingOnly={
            deviceSettings?.notifications.devices.some(
              (device) => device.enabled && !(device.kind === "desktop" && device.alertsBlocked),
            ) ?? false
          }
          environmentId={chosen}
          connected={mailboxMachine?.connected === true}
          {...(pushEnv === undefined ? {} : { env: pushEnv })}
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

function useSavedThreadTitle(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  connected: boolean,
) {
  const ref = threadId === null ? null : scopeThreadRef(environmentId, threadId);
  const listed = useQuietThreadShellSelector(ref, shellTitle);
  const family = useEnvironmentQuery(
    connected && ref !== null && listed === null
      ? threadFamilies.familyAtom(environmentId, ref.threadId)
      : null,
  );
  return listed ?? family.data?.threads.find((row) => row.id === threadId)?.title.trim() ?? null;
}

function ScreenerThreadPicker({
  environmentId,
  connected,
  threadId,
  disabled,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly threadId: ThreadId | null;
  readonly disabled: boolean;
  readonly onSelect: (threadId: ThreadId | null) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const noneLabel = gt`None`;
  const untitled = gt`Untitled thread`;
  const savedTitle = useSavedThreadTitle(environmentId, threadId, connected);
  const currentTitle = threadId === null ? noneLabel : savedTitle || gt`Thread ${{ id: threadId }}`;
  const delegatedUnderParent = useDelegatedUnderParent();
  const shells = useDestinationThreadShells(open && !disabled);
  useThreadSearch(open && !disabled ? [environmentId] : [], query, { titlesOnly: true });
  const visibleThreads = filterVisibleThreadListThreads(shells, {
    delegatedUnderParent,
    environmentId,
  })
    .filter((thread) => thread.id !== threadId && threadTitleMatchesQuery(thread.title, query))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, LISTED_THREADS);
  const noneOption: { readonly value: ScreenerChoice; readonly label: string } = {
    value: NONE_VALUE,
    label: noneLabel,
  };
  const options: ReadonlyArray<{ readonly value: ScreenerChoice; readonly label: string }> = [
    ...(query.trim() === "" || threadTitleMatchesQuery(noneLabel, query) ? [noneOption] : []),
    ...(threadId !== null && threadTitleMatchesQuery(currentTitle, query)
      ? [{ value: threadId, label: currentTitle }]
      : []),
    ...visibleThreads.map((thread) => ({
      value: thread.id,
      label: thread.title.trim() || untitled,
    })),
  ];
  const values = options.map((option) => option.value);
  const selectedValue: ScreenerChoice = threadId ?? NONE_VALUE;
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };

  return (
    <Combobox
      items={values}
      filteredItems={values}
      filter={null}
      autoHighlight
      open={open && !disabled}
      onOpenChange={changeOpen}
      value={selectedValue}
      onValueChange={(next) => {
        if (next !== null && next !== selectedValue) {
          onSelect(next === NONE_VALUE ? null : next);
        }
        changeOpen(false);
      }}
    >
      <ComboboxTrigger
        aria-label={gt`Screened by`}
        disabled={disabled}
        render={<Button variant="outline" size="sm" />}
        className="w-full justify-between sm:w-48"
      >
        {threadId !== null ? (
          <MessageSquareIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        ) : null}
        <span className="min-w-0 flex-1 truncate text-left" dir={textDirection(currentTitle)}>
          {currentTitle}
        </span>
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </ComboboxTrigger>
      <ComboboxPopup align="end" side="bottom" className="w-80">
        <ComboboxSearchInput
          aria-label={gt`Search threads`}
          placeholder={gt`Search all threads...`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxEmpty>
          <T>No threads found.</T>
        </ComboboxEmpty>
        <ComboboxList scrollAreaClassName="max-h-72">
          {options.map((option, index) => (
            <ComboboxItem key={option.value} index={index} value={option.value}>
              <span className="block truncate" dir={textDirection(option.label)}>
                {option.label}
              </span>
            </ComboboxItem>
          ))}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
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
      descriptionInline
      description={why}
    />
  );
}
