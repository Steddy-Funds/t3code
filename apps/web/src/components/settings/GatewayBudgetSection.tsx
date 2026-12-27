import { useAtomValue } from "@effect/atom-react";
import { audibleLoginNeeds, loginNeedStatus } from "@t3tools/client-runtime/gateway-logins";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { threadTitleMatchesQuery } from "@t3tools/client-runtime/state/thread-search";
import {
  isSecretReference,
  ThreadId,
  type EnvironmentId,
  type GatewayBudgetCheckResult,
  type ServerSettingsPatch,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, MessageSquareIcon, Trash2Icon } from "lucide-react";
import { useRef, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import {
  useDelegatedUnderParent,
  useDestinationThreadShells,
  useQuietThreadShellSelector,
} from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { useOutageFormat } from "../../state/providerOutages";
import { useThreadSearch } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { threadFamilies } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { OutageDot } from "../outages/OutageDot";
import { OutageLinkButton } from "../outages/OutageLinkButton";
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
import { DraftInput } from "../ui/draft-input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type GatewayBudgetPatch = NonNullable<ServerSettingsPatch["gatewayBudget"]>;
type CheckState = "pending" | GatewayBudgetCheckResult | null;

const LISTED_THREADS = 50;

function isGatewayAddress(value: string) {
  const url = URL.parse(value);
  return (
    url !== null &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" &&
    url.password === ""
  );
}

function checkMessage(
  result: GatewayBudgetCheckResult,
  { machine, managed }: { readonly machine: string; readonly managed: boolean },
  gt: ReturnType<typeof useGT>,
): { readonly tone: "good" | "attention" | "bad"; readonly text: string } {
  switch (result._tag) {
    case "Accepted":
      return result.role === "manager"
        ? { tone: "good", text: gt`The gateway accepted the key.` }
        : {
            tone: managed ? "attention" : "good",
            text: gt`The gateway accepted the key. It can read budgets, not change them.`,
          };
    case "BudgetsOff":
      return {
        tone: "attention",
        text: gt`The gateway accepted the key, but its budgets are turned off.`,
      };
    case "NotConfigured":
      return { tone: "attention", text: gt`Enter the gateway key first.` };
    case "InvalidAddress":
      return { tone: "bad", text: gt`The gateway URL is not a valid address.` };
    case "KeyUnreadable":
      return { tone: "bad", text: gt`The key could not be read from its secret provider.` };
    case "KeyRejected":
      return { tone: "bad", text: gt`The gateway rejected the key.` };
    case "Unreachable":
      return { tone: "bad", text: gt`Could not reach the gateway from ${{ machine }}.` };
    case "NoBudgets":
      return { tone: "bad", text: gt`This gateway has no budgets. Check its URL or update it.` };
    case "UnknownAnswer":
      return {
        tone: "bad",
        text: gt`The gateway's answer could not be read. Update T3 Code or the gateway.`,
      };
    case "KeyFileRefused":
      return {
        tone: "bad",
        text:
          result.reason === "not_removed"
            ? gt`The key was saved, but its file could not be deleted from ${{ machine }}. Delete it there.`
            : gt`The key file on ${{ machine }} was not accepted. The server log there says why.`,
      };
  }
}

export function GatewayBudgetSection({
  environmentId,
  environmentLabel,
  saved,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly saved: UnifiedSettings["gatewayBudget"];
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const secretSources = useSecretSources(environmentId);
  const canCheck = useAtomValue(serverEnvironment.checkGatewayBudget.permissionAtom(environmentId));
  const checkGatewayBudget = useAtomCommand(serverEnvironment.checkGatewayBudget);
  const [rejectedUrl, setRejectedUrl] = useState<string | null>(null);
  const [check, setCheck] = useState<CheckState>(null);
  const settingsVersion = useRef(0);
  const lastSaveSucceeded = useRef(Promise.resolve(true));
  const keySaved = saved.key !== "";
  const checked =
    check === null || check === "pending"
      ? null
      : checkMessage(
          check,
          { machine: environmentLabel, managed: saved.managingThreadId !== "" },
          gt,
        );

  const save = (patch: GatewayBudgetPatch) => {
    settingsVersion.current += 1;
    setCheck(null);
    lastSaveSucceeded.current = new Promise((resolve) => {
      updateSettings(
        { gatewayBudget: patch },
        { onSaved: () => resolve(true), onFailed: () => resolve(false) },
      );
    });
  };

  const runCheck = async () => {
    const askedAbout = settingsVersion.current;
    setCheck("pending");
    const response = (await lastSaveSucceeded.current)
      ? await checkGatewayBudget({ environmentId, input: {} })
      : null;
    if (askedAbout !== settingsVersion.current) return;
    setCheck(response?._tag === "Success" ? response.value : null);
  };

  return (
    <SettingsSection {...searchableSetting("gateway-budget")}>
      <SettingsRow
        title={gt`Gateway URL`}
        description={gt`A CLIProxyAPI gateway that gives each key a budget. Agents can see what is left and when more opens.`}
        status={
          rejectedUrl === null ? undefined : (
            <span role="alert" className="text-destructive">
              {gt`Enter an http or https address without a user name or password.`}
            </span>
          )
        }
        control={
          <div className="w-full sm:w-72">
            <DraftInput
              nativeInput
              size="sm"
              font="mono"
              aria-label={gt`Gateway URL`}
              aria-invalid={rejectedUrl !== null}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://gateway.example.com"
              disabled={readOnly}
              value={rejectedUrl ?? saved.url}
              onCommit={(next) => {
                const url = next.trim();
                if (url !== "" && !isGatewayAddress(url)) {
                  setRejectedUrl(next);
                  return;
                }
                setRejectedUrl(null);
                if (url !== saved.url) save({ url });
              }}
            />
          </div>
        }
      />
      {saved.url === "" ? null : (
        <>
          <SettingsRow
            title={gt`Gateway key`}
            descriptionInline
            description={gt`A manager key lets the managing thread change budgets. Any other key only reads them.`}
            control={
              <div className="flex w-full min-w-0 items-start gap-1.5 sm:w-72">
                <div className="min-w-0 flex-1">
                  <SecretSourceInput
                    size="sm"
                    aria-label={gt`Gateway key`}
                    disabled={readOnly}
                    value={isSecretReference(saved.key) ? saved.key : ""}
                    configured={keySaved}
                    sources={secretSources}
                    onCommit={(next) => {
                      const key = next.trim();
                      if (key !== "") save({ key });
                    }}
                    onSecretChange={(secret) => save({ key: secret ?? "" })}
                  />
                </div>
                {keySaved && !readOnly ? (
                  <RemoveButton label={gt`Remove key`} onClick={() => save({ key: "" })} />
                ) : null}
              </div>
            }
          />
          <SettingsRow
            title={gt`Managing thread`}
            descriptionInline
            description={gt`The only thread that can change budgets. T3 Code messages it when one runs out or has some to spare.`}
            control={
              <div className="flex w-full min-w-0 items-center gap-1.5 sm:w-72">
                <ManagingThreadPicker
                  environmentId={environmentId}
                  threadId={
                    saved.managingThreadId === "" ? null : ThreadId.make(saved.managingThreadId)
                  }
                  disabled={readOnly}
                  onSelect={(managingThreadId) => save({ managingThreadId })}
                />
                {saved.managingThreadId !== "" && !readOnly ? (
                  <RemoveButton
                    label={gt`Clear managing thread`}
                    onClick={() => save({ managingThreadId: "" })}
                  />
                ) : null}
              </div>
            }
          />
          <SettingsRow
            title={gt`Connection`}
            status={
              checked === null ? undefined : (
                <span
                  role="status"
                  className={cn(
                    checked.tone === "good" && "text-success-foreground",
                    checked.tone === "attention" && "text-warning-foreground",
                    checked.tone === "bad" && "text-destructive",
                  )}
                >
                  {checked.text}
                </span>
              )
            }
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={!canCheck || check === "pending"}
                onClick={() => void runCheck()}
              >
                {check === "pending" ? gt`Checking…` : gt`Check connection`}
              </Button>
            }
          />
          <LoginsNeedingUser environmentId={environmentId} />
        </>
      )}
    </SettingsSection>
  );
}

function LoginsNeedingUser({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const format = useOutageFormat();
  const machines = useAtomValue(environmentPresentations.outageMachinesAtom);
  const needs = audibleLoginNeeds(
    machines.filter((machine) => machine.environmentId === environmentId),
  );
  return needs.map((need) => (
    <SettingsRow
      key={need.key}
      title={need.login}
      status={
        <span className="flex items-center gap-1.5">
          <OutageDot tone="act" />
          {m(loginNeedStatus(need, format))}
        </span>
      }
      control={
        need.dashboardUrl === null ? undefined : (
          <OutageLinkButton url={need.dashboardUrl}>{gt`Sign in`}</OutageLinkButton>
        )
      }
    />
  ));
}

function RemoveButton({
  label,
  onClick,
}: {
  readonly label: string;
  readonly onClick: () => void;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button size="icon-xs" variant="ghost-muted" aria-label={label} onClick={onClick}>
          <Trash2Icon />
        </Button>
      }
      label={label}
    />
  );
}

const shellTitle = (shell: EnvironmentThreadShell | null) => shell?.title.trim() || null;

function useSavedThreadTitle(environmentId: EnvironmentId, threadId: ThreadId | null) {
  const ref = threadId === null ? null : scopeThreadRef(environmentId, threadId);
  const listed = useQuietThreadShellSelector(ref, shellTitle);
  const family = useEnvironmentQuery(
    ref !== null && listed === null ? threadFamilies.familyAtom(environmentId, ref.threadId) : null,
  );
  return listed ?? family.data?.threads.find((row) => row.id === threadId)?.title.trim() ?? null;
}

function ManagingThreadPicker({
  environmentId,
  threadId,
  disabled,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly disabled: boolean;
  readonly onSelect: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const savedTitle = useSavedThreadTitle(environmentId, threadId);
  const delegatedUnderParent = useDelegatedUnderParent();
  const shells = useDestinationThreadShells(open);
  useThreadSearch(open ? [environmentId] : [], query, { titlesOnly: true });
  const label =
    threadId === null ? gt`Choose a thread` : savedTitle || gt`Thread ${{ id: threadId }}`;
  const untitled = gt`Untitled thread`;
  const threads = filterVisibleThreadListThreads(shells, { delegatedUnderParent, environmentId })
    .filter((thread) => threadTitleMatchesQuery(thread.title, query))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, LISTED_THREADS);
  const ids = threads.map((thread) => thread.id);
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };

  return (
    <Combobox
      items={ids}
      filteredItems={ids}
      filter={null}
      autoHighlight
      open={open && !disabled}
      onOpenChange={changeOpen}
      value={threadId}
      onValueChange={(next) => {
        if (next !== null && next !== threadId) onSelect(next);
        changeOpen(false);
      }}
    >
      <ComboboxTrigger
        aria-label={gt`Managing thread`}
        disabled={disabled}
        render={<Button variant="outline" size="sm" />}
        className="min-w-0 flex-1 justify-between"
      >
        <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-left" dir={textDirection(label)}>
          {label}
        </span>
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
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
          {threads.map((thread, index) => (
            <ComboboxItem key={thread.id} index={index} value={thread.id}>
              <span className="block truncate" dir={textDirection(thread.title)}>
                {thread.title.trim() || untitled}
              </span>
            </ComboboxItem>
          ))}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}
