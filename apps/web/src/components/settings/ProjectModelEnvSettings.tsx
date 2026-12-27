import {
  MODEL_ENV_DESCRIPTION,
  MODEL_ENV_VALUE_KINDS,
  modelEnvError,
  modelEnvPatch,
  modelEnvPath,
  modelEnvRows,
  modelEnvRowText,
  type ModelEnvValueKind,
  modelEnvValueKind,
  modelEnvValueOf,
  projectModelEnv,
  withModelEnvVariable,
  withoutModelEnvVariable,
} from "@t3tools/client-runtime/state/model-env";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope, type ModelEnv, type ServerSettings } from "@t3tools/contracts";
import { PlusIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useState } from "react";

import { useT3ProjectFileState } from "../../hooks/useT3ProjectFileScripts";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { WithSettingsHelp } from "./SettingsHelp";
import { SettingsRow, SettingsSection } from "./settingsLayout";

interface Variable {
  readonly name: string;
  readonly value: string;
}

export function ProjectModelEnvSettings({
  members,
}: {
  members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const checkouts = members.flatMap((member) => {
    const environment = environments.find((entry) => entry.environmentId === member.environmentId);
    const config = environment?.serverConfig;
    return !member.isScratch && config?.environment.capabilities.modelEnv
      ? [
          {
            member,
            settings: config.settings,
            isConnected: environment?.connection.phase === "connected",
          },
        ]
      : [];
  });
  if (checkouts.length === 0) return null;
  return (
    <SettingsSection
      id="project-model-env"
      title={gt`Variables for apps`}
      description={m(MODEL_ENV_DESCRIPTION)}
    >
      {checkouts.map((checkout) => (
        <CheckoutModelEnv key={checkout.member.physicalProjectKey} {...checkout} />
      ))}
    </SettingsSection>
  );
}

function CheckoutModelEnv({
  member,
  settings,
  isConnected,
}: {
  member: SidebarProjectGroupMember;
  settings: ServerSettings;
  isConnected: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, id: projectId } = member;
  const canChange = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const projectFile = useT3ProjectFileState(environmentId, member.workspaceRoot);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<Variable | "new" | null>(null);
  const current = projectModelEnv(settings, projectId, projectFile.file);
  const rows = modelEnvRows(current.variables);
  const canSave = canChange && isConnected && !saving && projectFile.status !== "loading";

  const save = async (modelEnv: ModelEnv | null) => {
    setSaving(true);
    const result = await updateSettings({
      environmentId,
      input: { patch: modelEnvPatch(settings, projectId, modelEnv) },
    });
    setSaving(false);
    if (result._tag === "Success") return true;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt`Could not save the variables`,
      ...(error instanceof Error ? { description: error.message } : {}),
    });
    return false;
  };

  return (
    <>
      <SettingsRow
        title={member.environmentLabel ?? gt`Environment`}
        descriptionInline
        description={member.workspaceRoot}
        control={
          <div className="flex items-center gap-1.5">
            {current.source === "project" && current.fileHasVariables ? (
              <Button size="xs" variant="ghost" disabled={!canSave} onClick={() => void save(null)}>
                <T>
                  Use <Var>t3.json</Var>
                </T>
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={!canSave}
              onClick={() => setEditing("new")}
            >
              <PlusIcon className="size-3.5" />
              <T>Add variable</T>
            </Button>
          </div>
        }
      />
      {rows.map((variable) => (
        <SettingsRow
          key={variable.name}
          className="py-2"
          title={
            <span className="flex min-w-0 items-center gap-2">
              <code className="min-w-0 truncate font-mono">{variable.name}</code>
              {current.source === "t3.json" ? (
                <Badge size="sm" variant="outline">
                  {"t3.json"}
                </Badge>
              ) : null}
            </span>
          }
          descriptionInline
          description={modelEnvRowText(variable, m)}
          control={
            <div className="flex items-center gap-1.5">
              <Button
                size="xs"
                variant="ghost"
                disabled={!canSave}
                aria-label={gt`Change ${{ name: variable.name }}`}
                onClick={() => setEditing(variable)}
              >
                <T context="verb, edits a variable">Change</T>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={!canSave}
                aria-label={gt`Remove ${{ name: variable.name }}`}
                onClick={() => void save(withoutModelEnvVariable(current, variable.name))}
              >
                <T context="verb, takes a variable out of a list">Remove</T>
              </Button>
            </div>
          }
        />
      ))}
      {current.source === "project" && rows.length === 0 && current.fileHasVariables ? (
        <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
          <T>
            The variables in <Var>t3.json</Var> are off for this project.
          </T>
        </p>
      ) : null}
      {editing === null ? null : (
        <VariableDialog
          variable={editing === "new" ? null : editing}
          taken={rows.map(({ name }) => name)}
          busy={saving}
          onSave={async (name, value) => {
            if (await save(withModelEnvVariable(current, name, value))) setEditing(null);
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

function VariableDialog({
  variable,
  taken,
  busy,
  onSave,
  onClose,
}: {
  variable: Variable | null;
  taken: ReadonlyArray<string>;
  busy: boolean;
  onSave: (name: string, value: string) => Promise<void>;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const [typedName, setName] = useState(variable?.name ?? "");
  const [kind, setKind] = useState<ModelEnvValueKind>(
    variable === null ? "key" : modelEnvValueKind(variable.value),
  );
  const [path, setPath] = useState(modelEnvPath(variable?.value ?? ""));
  const [submitted, setSubmitted] = useState(false);
  const name = typedName.trim();
  const value = modelEnvValueOf(kind, path);
  const nameError =
    modelEnvError(name, "", m) ??
    (variable === null && taken.includes(name) ? gt`This project already has ${{ name }}.` : null);
  const pathError = nameError === null ? modelEnvError(name, value, m) : null;
  const kinds = MODEL_ENV_VALUE_KINDS.map((entry) => ({
    value: entry.kind,
    label: m(entry.label),
  }));

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <WithSettingsHelp help={<T>Threads get it the next time their agent starts.</T>}>
            <DialogTitle>
              {variable === null ? (
                <T>Add a variable</T>
              ) : (
                <T>
                  Change <Var>{variable.name}</Var>
                </T>
              )}
            </DialogTitle>
          </WithSettingsHelp>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              setSubmitted(true);
              if (!nameError && !pathError && !busy) void onSave(name, value);
            }}
          >
            {variable === null ? (
              <div className="grid gap-1.5">
                <Label htmlFor={`${formId}-name`}>
                  <T context="field label: name of an environment variable">Name</T>
                </Label>
                <Input
                  id={`${formId}-name`}
                  font="mono"
                  autoComplete="off"
                  autoFocus
                  spellCheck={false}
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- An environment variable's name.
                  placeholder="OPENAI_API_KEY"
                  value={typedName}
                  onChange={(event) => setName(event.target.value)}
                />
                {submitted && nameError ? (
                  <p role="alert" className="text-xs text-destructive">
                    {nameError}
                  </p>
                ) : null}
              </div>
            ) : null}
            <div className="grid gap-1.5">
              <Label>
                <T context="field label: what an environment variable holds">Value</T>
              </Label>
              <Select
                items={kinds}
                value={kind}
                onValueChange={(next) => next !== null && setKind(next)}
              >
                <SelectTrigger autoFocus={variable !== null} aria-label={gt`Value`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {kinds.map((entry) => (
                    <SelectItem key={entry.value} value={entry.value}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            {kind === "url" ? (
              <div className="grid gap-1.5">
                <Label htmlFor={`${formId}-path`}>
                  <T>Path after the address (optional)</T>
                </Label>
                <Input
                  id={`${formId}-path`}
                  font="mono"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="/v1"
                  value={path}
                  onChange={(event) => setPath(event.target.value)}
                />
                {submitted && pathError ? (
                  <p role="alert" className="text-xs text-destructive">
                    {pathError}
                  </p>
                ) : null}
              </div>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={busy}>
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
