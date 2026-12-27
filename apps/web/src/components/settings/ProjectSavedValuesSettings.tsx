import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  projectSavedValues,
  savedValueError,
  savedValueNameError,
  savedValueOf,
  SAVED_VALUES_DESCRIPTION,
} from "@t3tools/client-runtime/state/saved-values";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type SavedValuePatch,
  type ServerSettings,
} from "@t3tools/contracts";
import { PlusIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useState } from "react";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SecretTextarea } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** Values are kept by one server, so each checkout has its own. */
export function ProjectSavedValuesSettings({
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
    return !member.isScratch && config?.environment.capabilities.savedValues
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
    <SettingsSection id="project-saved-values" title={gt`Saved values`}>
      <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        {m(SAVED_VALUES_DESCRIPTION)}
      </p>
      {checkouts.map((checkout) => (
        <CheckoutSavedValues key={checkout.member.physicalProjectKey} {...checkout} />
      ))}
    </SettingsSection>
  );
}

function CheckoutSavedValues({
  member,
  settings,
  isConnected,
}: {
  member: SidebarProjectGroupMember;
  settings: ServerSettings;
  isConnected: boolean;
}) {
  const gt = useGT();
  const { environmentId, id: projectId } = member;
  const canChange = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canManageLogins = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  /** The name to replace the value of, or "" to add one. */
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [noSecret, setNoSecret] = useState(false);
  const values = projectSavedValues(settings, projectId);
  const canSwitch = canChange && isConnected && !saving;
  const canSave = canSwitch && canManageLogins;

  /** `null` removes it. */
  const save = async (name: string, change: SavedValuePatch | null, noSecret = false) => {
    setSaving(true);
    const result = await updateSettings({
      environmentId,
      input: {
        patch: {
          projectSavedValues: { [projectId]: { [name]: change } },
          ...(noSecret && { forgetSavedValues: { [projectId]: [name] } }),
        },
      },
    });
    setSaving(false);
    if (result._tag === "Success") return true;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt`Could not save the change to ${{ name }}`,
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
          <Button size="xs" variant="outline" disabled={!canSave} onClick={() => setEditing("")}>
            <PlusIcon className="size-3.5" />
            <T>Add value</T>
          </Button>
        }
      />
      {values.map(({ name, enabled }) => (
        <SettingsRow
          key={name}
          className="py-2"
          title={<code className="block truncate font-mono">{name}</code>}
          control={
            <div className="flex items-center gap-1.5">
              <Button
                size="xs"
                variant="ghost"
                disabled={!canSave}
                aria-label={gt`Replace the value of ${{ name }}`}
                onClick={() => setEditing(name)}
              >
                <T>Replace</T>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={!canSwitch}
                aria-label={gt`Remove ${{ name }}`}
                onClick={() => {
                  setNoSecret(false);
                  setRemoving(name);
                }}
              >
                <T context="verb, deletes a saved login or key">Remove</T>
              </Button>
              <Switch
                checked={enabled}
                disabled={!canSwitch}
                aria-label={gt`Let agents use ${{ name }}`}
                onCheckedChange={(checked) => void save(name, { enabled: checked })}
              />
            </div>
          }
        />
      ))}
      {isConnected && !(canChange && canManageLogins) ? (
        <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
          <T>This connection cannot add values.</T>
        </p>
      ) : null}
      {removing === null ? null : (
        <AlertDialog open onOpenChange={(open) => !open && setRemoving(null)}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <T>
                  Remove <Var>{removing}</Var>?
                </T>
              </AlertDialogTitle>
              <AlertDialogDescription>
                <T>
                  Commands can no longer use it. Also revoke the key where it came from, since a
                  sandbox can still hold a copy.
                </T>{" "}
                <T>
                  T3 Code goes on hiding it, and keeps files that hold it out of saves and pushes,
                  for as long as a sandbox or save can still have it.
                </T>
              </AlertDialogDescription>
              <label className="flex cursor-pointer items-start gap-2.5 text-left text-sm">
                <Checkbox
                  className="mt-0.5"
                  checked={noSecret}
                  onCheckedChange={(checked) => setNoSecret(checked === true)}
                />
                <T>It wasn’t a secret: stop looking for it</T>
              </label>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>
                <T>Cancel</T>
              </AlertDialogClose>
              <Button
                variant="destructive"
                disabled={!canSwitch}
                onClick={() => {
                  setRemoving(null);
                  void save(removing, null, noSecret);
                }}
              >
                <T context="verb, deletes a saved login or key">Remove</T>
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      )}
      {editing === null ? null : (
        <SavedValueDialog
          name={editing}
          taken={values.map(({ name }) => name)}
          busy={saving}
          onSave={async (name, value) => {
            if (await save(name, { value })) setEditing(null);
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

function SavedValueDialog({
  name: replaced,
  taken,
  busy,
  onSave,
  onClose,
}: {
  name: string;
  taken: ReadonlyArray<string>;
  busy: boolean;
  onSave: (name: string, value: string) => Promise<void>;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const [typedName, setName] = useState(replaced);
  const [typedValue, setValue] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const name = typedName.trim();
  const value = savedValueOf(typedValue);
  const nameError =
    savedValueNameError(name, m) ??
    (!replaced && taken.includes(name) ? gt`This project already has ${{ name }}.` : null);
  const valueError = savedValueError(value, m);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {replaced ? (
              <T>
                Replace <Var>{replaced}</Var>
              </T>
            ) : (
              <T>Add a saved value</T>
            )}
          </DialogTitle>
          <DialogDescription>
            <T>
              These settings never show it again. Agents can use it as soon as it is saved, for
              anything the key allows. If a command writes it to a file, people who can open the
              thread’s files see it there.
            </T>
            {replaced ? (
              <>
                {" "}
                <T>
                  Also revoke the old key where it came from, since a sandbox can still hold a copy.
                </T>
              </>
            ) : null}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              setSubmitted(true);
              if (!nameError && !valueError && !busy) void onSave(name, value);
            }}
          >
            {replaced ? null : (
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
                  placeholder="NPM_TOKEN"
                  value={typedName}
                  onChange={(event) => setName(event.target.value)}
                />
                {submitted && nameError ? (
                  <p role="alert" className="text-xs text-destructive">
                    {nameError}
                  </p>
                ) : null}
              </div>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor={`${formId}-value`}>
                <T context="field label: the login or key to save">Value</T>
              </Label>
              <SecretTextarea
                id={`${formId}-value`}
                autoFocus={replaced !== ""}
                placeholder={gt`Paste the login or key`}
                value={typedValue}
                onChange={(event) => setValue(event.target.value)}
              />
              {submitted && valueError ? (
                <p role="alert" className="text-xs text-destructive">
                  {valueError}
                </p>
              ) : null}
            </div>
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
