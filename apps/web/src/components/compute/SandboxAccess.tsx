import {
  computeProviderName,
  computeShortName,
  grantableTargets,
  sameComputeTarget,
} from "@t3tools/client-runtime/state/compute";
import { isFullCommit } from "@t3tools/client-runtime/state/compute-choice";
import { takesNew } from "@t3tools/client-runtime/state/compute-start";
import {
  type ComputeAdapterId,
  type ComputeBudget,
  type ComputeGrant,
  type ComputeGrantInput,
  type ComputeInventory,
  type ComputeSandboxPermission,
  type ComputeSandboxTarget,
  EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { type ReactNode, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { ensureLocalApi } from "~/localApi";
import { computeEnvironment, useSandboxHostName, useThreadSandboxed } from "~/state/compute";
import { useProjects, useQuietThreadShell } from "~/state/entities";
import { useLinkedEnvironments } from "~/state/peerLinks";
import { useEnvironmentQuery, useEnvironmentQueryData } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import {
  grantExpiresAtMs,
  isActiveGrant,
  parseLines,
  RAW_ACCESS_OPERATIONS,
  type RawAccess,
} from "./sandbox.logic";
import { DurationField, SandboxView } from "./SandboxView";
import { useSandboxRequest } from "./useSandboxRequest";

export type GrantPreset =
  | { readonly kind: "sandbox"; readonly target?: ComputeSandboxTarget }
  | {
      readonly kind: "create";
      readonly adapterId: ComputeAdapterId;
      readonly product: string;
    };

/** Everything the thread was allowed to use, for an administrator to end or add to. */
export function SandboxAccess({
  threadRef,
  onBack,
  onGrant,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onBack: () => void;
  readonly onGrant: () => void;
}) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const now = useNowMinuteMs();
  const grants = useEnvironmentQuery(
    computeEnvironment.grants({ environmentId, input: { threadId } }),
  );
  const inventory = useEnvironmentQueryData(computeEnvironment.inventory(environmentId));
  const active = (grants.data ?? []).filter((grant) => isActiveGrant(grant, now));
  return (
    <SandboxView
      title={gt`What this thread may use`}
      error={grants.error}
      onBack={onBack}
      footer={
        <Button size="sm" onClick={onGrant}>
          <T>Give access…</T>
        </Button>
      }
    >
      {grants.data === null && grants.error === null ? <Spinner size="sm" /> : null}
      {grants.data !== null && active.length === 0 ? (
        <p>
          <T>No sandboxes and no other machines.</T>
        </p>
      ) : null}
      {active.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {active.map((grant) => (
            <GrantRow
              key={grant.grantId}
              grant={grant}
              inventory={inventory}
              environmentId={environmentId}
            />
          ))}
        </ul>
      ) : null}
    </SandboxView>
  );
}

function GrantRow({
  grant,
  inventory,
  environmentId,
}: {
  readonly grant: ComputeGrant;
  readonly inventory: ComputeInventory | null;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const format = useClientSettings((settings) => settings.timestampFormat);
  const revoke = useAtomCommand(computeEnvironment.revoke, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const { scope } = grant;
  const target =
    scope.kind === "sandbox"
      ? inventory?.items.find((item) => sameComputeTarget(item.target, scope.target))?.target
      : undefined;
  const name =
    scope.kind === "raw"
      ? scope.target.name
      : scope.kind === "sandbox"
        ? target
          ? computeShortName(target.name)
          : gt`Sandbox`
        : gt`New sandboxes: ${{ products: scope.products.join(", ") }}`;
  const level =
    scope.kind !== "raw"
      ? null
      : scope.deploy
        ? scope.deploy.command === undefined
          ? gt`Puts files in one folder, runs nothing`
          : gt`Puts files in one folder and runs one command there`
        : scope.operations.includes("exec")
          ? gt`Runs commands on the whole machine`
          : scope.operations.includes("write")
            ? gt`Reads and changes files, runs nothing`
            : gt`Reads files, runs nothing`;
  const confirmRevoke = async () => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      scope.kind === "raw" && scope.deploy?.command !== undefined
        ? gt`Revoke access to ${{ name }}?\nThe command ends if it still runs. A program it has left running goes on until you stop it on that machine.`
        : gt`Revoke access to ${{ name }}?\nEverything still running with this access stops, including in threads this one started. It can take a moment until that is confirmed.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    await send(
      revoke({
        environmentId,
        input: {
          threadId: grant.threadId,
          grantId: grant.grantId,
          expectedRevision: grant.revision,
        },
      }),
    );
  };
  const until = formatDateTimeTimestamp(new Date(grant.expiresAtMs).toISOString(), format);
  return (
    <li className="flex items-start gap-3">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate font-medium">
          <Var>{name}</Var>
        </span>
        {level === null ? null : <span className="text-xs">{level}</span>}
        <span className="text-muted-foreground text-xs">{gt`Until ${{ until }}`}</span>
        {scope.kind === "create" ? null : (
          <span className="font-mono text-muted-foreground text-xs wrap-anywhere">
            {scope.roots.join(", ")}
          </span>
        )}
        {scope.kind === "raw" && scope.deploy?.command !== undefined ? (
          <span dir="ltr" className="font-mono text-xs whitespace-pre-wrap wrap-anywhere">
            {scope.deploy.command}
          </span>
        ) : null}
        {scope.kind === "sandbox" && scope.skills ? (
          <span className="text-xs wrap-anywhere">
            {gt`Skills from ${{ repository: scope.skills.repository }} at ${{ commit: scope.skills.commit.slice(0, 10) }}: ${{ skills: scope.skills.selection.join(", ") }}`}
          </span>
        ) : null}
        {error ? (
          <span role="alert" className="text-destructive text-xs">
            {error}
          </span>
        ) : null}
      </span>
      <Button
        variant="destructive-outline"
        size="xs"
        aria-label={gt`Revoke access to ${{ name }}`}
        disabled={pending}
        onClick={() => void confirmRevoke()}
      >
        <T context="verb, end access">Revoke</T>
      </Button>
    </li>
  );
}

// Everything a thread needs to work inside the sandbox. The rest reaches past it, so it is asked.
const WORK_OPERATIONS: readonly ComputeSandboxPermission[] = [
  "bind",
  "read",
  "write",
  "git",
  "exec",
  "terminal",
  "service",
  "preview",
  "capture",
  "replace",
];
type ExtraOperation = "offload" | "lease" | "stop" | "skills";

/** Where a sandbox's jobs keep their files. It refuses folders outside. */
const SANDBOX_HOME = "/home/t3-job";

const createKey = (rate: ComputeBudget["policy"]["rates"][number]) =>
  `create:${rate.adapterId}:${rate.product}`;

/** Gives the thread one more sandbox, linked machine or kind of new sandbox, for a limited time. */
export function GrantForm({
  threadRef,
  preset,
  onBack,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly preset: GrantPreset;
  readonly onBack: () => void;
}) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const hostName = useSandboxHostName(environmentId);
  const linked = useLinkedEnvironments(environmentId);
  const sandboxed = useThreadSandboxed(threadRef);
  const shell = useQuietThreadShell(threadRef);
  const inventory = useEnvironmentQueryData(computeEnvironment.inventory(environmentId));
  const grant = useAtomCommand(computeEnvironment.grant, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();

  const [picked, setPicked] = useState<string | null>(
    preset.kind === "create"
      ? createKey({ ...preset, hourlyMicros: 0 })
      : (preset.target?.targetId ?? null),
  );
  const [typedFolders, setFolders] = useState<string | null>(null);
  const [extras, setExtras] = useState<ReadonlySet<ExtraOperation>>(new Set());
  const [skills, setSkills] = useState({ repository: "", commit: "", paths: "" });
  const [access, setAccess] = useState<RawAccess>("read");
  const [seconds, setSeconds] = useState(8 * 3600);

  // The server reads skills only from a repository that is already a project on it.
  const repositories = [
    ...new Set(
      useProjects().flatMap((project) =>
        project.environmentId === environmentId && project.repositoryIdentity
          ? [project.repositoryIdentity.canonicalKey]
          : [],
      ),
    ),
  ].sort();
  const skillSource = {
    repository: skills.repository || (repositories[0] ?? ""),
    commit: skills.commit.trim().toLowerCase(),
    selection: parseLines(skills.paths),
  };
  const skillsReady =
    skillSource.repository !== "" &&
    isFullCommit(skillSource.commit) &&
    skillSource.selection.length > 0;

  const sandboxes = grantableTargets(inventory, []);
  const products = (inventory?.budget?.policy.rates ?? []).filter((rate) =>
    inventory?.adapters.some(
      (adapter) => adapter.adapterId === rate.adapterId && takesNew(adapter),
    ),
  );
  // The server gives a whole machine only to a thread a person started with full access.
  const mayReachMachines =
    shell !== null &&
    shell.runtimeMode === "full-access" &&
    shell.interactionMode === "default" &&
    shell.lineage.parentThreadId === null;
  const items = [
    ...sandboxes.map(({ target }) => ({
      value: target.targetId as string,
      label: `${computeShortName(target.name)} · ${computeProviderName(target.provider, m)} · ${hostName(target.environmentId)}`,
    })),
    ...products.map((rate) => ({
      value: createKey(rate),
      label: gt`New sandboxes: ${{ products: rate.product }}`,
    })),
    ...(mayReachMachines
      ? [...(sandboxed ? [environmentId] : []), ...linked.keys()].map((id) => ({
          value: `raw:${id}`,
          label: gt`${{ machine: hostName(id) }}, the machine itself`,
        }))
      : []),
  ];
  const value = picked ?? items[0]?.value ?? null;
  const sandbox = sandboxes.find(({ target }) => target.targetId === value)?.target;
  const product = products.find((rate) => createKey(rate) === value);
  const machineId = value?.startsWith("raw:") ? EnvironmentId.make(value.slice(4)) : undefined;
  const machine = machineId === undefined ? "" : hostName(machineId);
  const folders = typedFolders ?? (sandbox ? `${SANDBOX_HOME}/project` : "");
  const roots = parseLines(folders);

  const scope: ComputeGrantInput["scope"] | null = product
    ? { kind: "create", adapterId: product.adapterId, products: [product.product] }
    : roots.length === 0 || (sandbox && extras.has("skills") && !skillsReady)
      ? null
      : sandbox
        ? {
            kind: "sandbox",
            target: { targetId: sandbox.targetId, generation: sandbox.generation },
            roots,
            operations: [...WORK_OPERATIONS, ...extras],
            ...(extras.has("skills") ? { skills: skillSource } : {}),
          }
        : machineId
          ? {
              kind: "raw",
              environmentId: machineId,
              roots,
              operations: RAW_ACCESS_OPERATIONS[access],
            }
          : null;

  const extra = (operation: ExtraOperation, label: ReactNode) => (
    <label className="flex items-center gap-2.5">
      <Checkbox
        checked={extras.has(operation)}
        onCheckedChange={(checked) => {
          const next = new Set(extras);
          if (checked === true) next.add(operation);
          else next.delete(operation);
          setExtras(next);
        }}
      />
      {label}
    </label>
  );

  return (
    <SandboxView
      title={gt`Give this thread access`}
      error={error}
      onBack={onBack}
      footer={
        <Button
          size="sm"
          variant={machineId !== undefined && access === "exec" ? "destructive" : "default"}
          disabled={scope === null || pending}
          onClick={() => {
            if (scope === null) return;
            void send(
              grant({
                environmentId,
                input: { threadId, expiresAtMs: grantExpiresAtMs(seconds), scope },
              }),
              onBack,
            );
          }}
        >
          {machineId !== undefined && access === "exec"
            ? gt`Allow commands on ${{ machine }}`
            : gt`Give access`}
        </Button>
      }
    >
      {inventory === null ? (
        <Spinner size="sm" />
      ) : (
        <Select
          items={items}
          value={value}
          onValueChange={(next) => {
            if (next !== null) setPicked(next);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Access to`}>
            <SelectValue placeholder={gt`No running sandbox or linked machine`} />
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {items.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
      {sandbox ? (
        <p className="text-muted-foreground">
          <T>
            Threads in the same sandbox can change each other&apos;s files and running commands.
          </T>
        </p>
      ) : null}
      {machineId === undefined ? null : (
        <>
          <RadioGroup
            aria-label={gt`What the thread may do there`}
            value={access}
            onValueChange={(next) => setAccess(next as RawAccess)}
          >
            <label className="flex items-center gap-2.5">
              <Radio value="read" />
              <T>Read files</T>
            </label>
            <label className="flex items-center gap-2.5">
              <Radio value="write" />
              <T>Read and change files</T>
            </label>
            <label className="flex items-center gap-2.5">
              <Radio value="exec" />
              <T>Run commands</T>
              <Badge variant="error" size="sm">
                <T>Whole machine</T>
              </Badge>
            </label>
          </RadioGroup>
          {access === "exec" ? (
            <p role="status" className="text-destructive">
              {gt`Commands run as the user T3 Code runs as on ${{ machine }} and can read, change or delete anything that user can. The folders below do not limit them. Threads this one starts with full access get the same.`}
            </p>
          ) : (
            <p role="status" className="text-muted-foreground">
              <T>This cannot run any command.</T>
            </p>
          )}
        </>
      )}
      {product ? null : (
        <label className="flex flex-col gap-1.5">
          {sandbox
            ? gt`Folders below ${{ home: SANDBOX_HOME }}, one a line`
            : gt`Folders, one a line`}
          <Textarea
            size="sm"
            rows={3}
            spellCheck={false}
            value={folders}
            onChange={(event) => setFolders(event.currentTarget.value)}
          />
        </label>
      )}
      {sandbox ? (
        <div className="flex flex-col gap-2">
          {extra("offload", <T>Send it test runs while working elsewhere</T>)}
          {extra("lease", <T>Reserve it, which can cost money</T>)}
          {extra("stop", <T>Stop it</T>)}
          {extra("skills", <T>Use skills from a repository</T>)}
        </div>
      ) : null}
      {sandbox && extras.has("skills") ? (
        <fieldset className="flex flex-col gap-3" aria-label={gt`Skills`}>
          <Select
            items={repositories.map((repository) => ({ value: repository, label: repository }))}
            value={skillSource.repository || null}
            onValueChange={(repository) => {
              if (repository !== null) setSkills((current) => ({ ...current, repository }));
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Repository with the skills`}>
              <SelectValue placeholder={gt`No project here has a Git remote`} />
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {repositories.map((repository) => (
                <SelectItem key={repository} value={repository}>
                  {repository}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <label className="flex flex-col gap-1.5">
            <T>Commit, the full hash</T>
            <Input
              size="sm"
              spellCheck={false}
              value={skills.commit}
              aria-invalid={
                (skillSource.commit !== "" && !isFullCommit(skillSource.commit)) || undefined
              }
              onChange={(event) => {
                const commit = event.currentTarget.value;
                setSkills((current) => ({ ...current, commit }));
              }}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <T>Skills and the files they need, one a line</T>
            <Textarea
              size="sm"
              rows={3}
              spellCheck={false}
              value={skills.paths}
              onChange={(event) => {
                const paths = event.currentTarget.value;
                setSkills((current) => ({ ...current, paths }));
              }}
            />
          </label>
        </fieldset>
      ) : null}
      <DurationField value={seconds} onChange={setSeconds} />
    </SandboxView>
  );
}
