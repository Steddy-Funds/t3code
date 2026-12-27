import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted, settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, MailDevice, MailNotifications } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { T, useGT } from "gt-react";
import {
  CheckIcon,
  MonitorIcon,
  SmartphoneIcon,
  Trash2Icon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { useContext, useRef, useState } from "react";

import { isMacPlatform } from "~/lib/utils";
import { ensureLocalApi, readLocalApi } from "~/localApi";
import {
  clearDesktopMailAlertsBlocked,
  getDesktopId,
  markOpenedNotificationSystemSettings,
  removeDevice,
  setApnsKey,
  setDeviceEnabled,
} from "~/mailboxDevices";
import { useAtomCommand } from "~/state/use-atom-command";

import { SettingsRow } from "../settings/settingsLayout";
import { Alert, AlertDescription } from "../ui/alert";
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
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";

interface MailDeviceSettingsProps {
  readonly id: string;
  readonly title: string;
  readonly environmentId: EnvironmentId;
  readonly notifications: MailNotifications;
  readonly canSetKey: boolean;
  readonly showKeyControl: boolean;
  readonly connected: boolean;
}

export function MailDeviceSettings({
  id,
  title,
  environmentId,
  notifications,
  canSetKey,
  showKeyControl,
  connected,
}: MailDeviceSettingsProps) {
  const gt = useGT();
  const canToggle = useAtomValue(setDeviceEnabled.permissionAtom(environmentId));
  const canRemove = useAtomValue(removeDevice.permissionAtom(environmentId));
  const keyLocked =
    showKeyControl && !canSetKey
      ? gt`This connection can't change the Apple push key on this machine. Open T3 Code on the mailbox machine or use a full-access connection.`
      : undefined;
  const description = !connected
    ? gt`The mailbox machine can't be reached.`
    : !canToggle && notifications.devices.length > 0
      ? gt`This connection can't change notifications on this machine.`
      : keyLocked;
  const managed = !connected
    ? gt`The mailbox machine can't be reached.`
    : (keyLocked ??
      (!canToggle ? gt`This connection can't change notifications on this machine.` : undefined));
  return (
    <SettingsRow
      id={id}
      title={title}
      managed={managed}
      description={description}
      descriptionInline
      control={
        showKeyControl ? (
          <ApplePushKey
            environmentId={environmentId}
            saved={notifications.hasApnsKey}
            canManage={canSetKey}
            connected={connected}
          />
        ) : null
      }
    >
      {notifications.devices.length > 0 ? (
        <ul className="mt-1 divide-y divide-border/60">
          {notifications.devices.map((device) => (
            <DeviceRow
              key={device.id}
              environmentId={environmentId}
              device={device}
              hasKey={notifications.hasApnsKey}
              canRemove={canRemove && connected}
              canToggle={canToggle && connected}
            />
          ))}
        </ul>
      ) : null}
    </SettingsRow>
  );
}

function DeviceRow({
  environmentId,
  device,
  hasKey,
  canRemove,
  canToggle,
}: {
  readonly environmentId: EnvironmentId;
  readonly device: MailDevice;
  readonly hasKey: boolean;
  readonly canRemove: boolean;
  readonly canToggle: boolean;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const toggle = useAtomCommand(setDeviceEnabled, { reportFailure: false });
  const remove = useAtomCommand(removeDevice, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const { id, name } = device;
  const isThisDesktop =
    device.kind === "desktop" &&
    Boolean(window.desktopBridge?.onMailPresence) &&
    device.id === getDesktopId();
  const change = async (enabled: boolean | null) => {
    setBusy(true);
    const result =
      enabled === null
        ? await remove({ environmentId, input: { id } })
        : await toggle({ environmentId, input: { id, enabled } });
    setBusy(false);
    if (result._tag === "Success" && enabled === true && isThisDesktop) {
      clearDesktopMailAlertsBlocked(registry);
    } else if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not change notifications for ${{ name }}`,
      });
    }
  };
  const DeviceIcon = device.kind === "iphone" ? SmartphoneIcon : MonitorIcon;
  const removeLabel = gt`Remove ${{ name }}`;
  const alertsBlocked =
    device.kind === "desktop" && device.enabled && device.alertsBlocked === true;
  const isThisMac =
    isThisDesktop &&
    (window.desktopBridge?.getClientPlatform?.() === "darwin" ||
      (window.desktopBridge?.getClientPlatform === undefined && isMacPlatform(navigator.platform)));
  const canOpenSettings =
    isThisMac && typeof window.desktopBridge?.openSystemSettings === "function";
  return (
    <li className="py-2 text-sm">
      <div className="flex min-w-0 items-center gap-2">
        <DeviceIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 wrap-anywhere">{name}</span>
        {device.enabled && device.kind === "iphone" && (!hasKey || !device.hasToken) ? (
          <Badge variant="warning">{!hasKey ? gt`Needs a key` : gt`Reconnect iPhone`}</Badge>
        ) : null}
        {alertsBlocked ? (
          <Badge variant="warning">
            <T>Notifications off</T>
          </Badge>
        ) : device.enabled && device.kind === "desktop" && !device.active ? (
          <Badge variant="secondary">
            <T>Away</T>
          </Badge>
        ) : null}
        <div className="ms-auto flex shrink-0 items-center gap-2">
          <Switch
            aria-label={name}
            checked={device.enabled}
            disabled={busy || !canToggle}
            onCheckedChange={(enabled) => void change(enabled)}
          />
          {device.kind === "desktop" && device.connected ? (
            <span className="size-7" />
          ) : (
            <SharedTooltipTrigger
              label={removeLabel}
              render={
                <Button
                  aria-label={removeLabel}
                  size="icon-sm"
                  variant="ghost-destructive"
                  disabled={!canRemove || busy}
                  onClick={() => void change(null)}
                >
                  <Trash2Icon />
                </Button>
              }
            />
          )}
        </div>
      </div>
      {alertsBlocked ? (
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 pl-6 text-xs text-muted-foreground">
          <p className="min-w-0 flex-1 text-pretty">
            {isThisMac
              ? gt`Notifications are off for T3 on this Mac. Turn on Allow Notifications for T3 Code in System Settings → Notifications.`
              : isThisDesktop
                ? gt`Notifications are off for T3 on this computer. Allow notifications for T3 Code in your system settings.`
                : gt`Notifications are off for T3 on that computer. Allow notifications for T3 Code in its system settings.`}
          </p>
          {canOpenSettings ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                markOpenedNotificationSystemSettings();
                void readLocalApi()
                  ?.shell.openSystemSettings("notifications")
                  .catch(() => {
                    toastManager.add({
                      type: "error",
                      title: gt`Could not open System Settings`,
                      description: gt`Open System Settings → Notifications manually.`,
                    });
                  });
              }}
            >
              <T>Open System Settings</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function ApplePushKey({
  environmentId,
  saved,
  canManage,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly saved: boolean;
  readonly canManage: boolean;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const update = useAtomCommand(setApnsKey, { reportFailure: false, reportDefect: false });
  const [open, setOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const remove = async () => {
    if (!canManage || !connected) return;
    const reply = await settlePromise(() =>
      ensureLocalApi().dialogs.confirm(
        gt`Remove the Apple push key? iPhones will stop receiving mail alerts.`,
        { variant: "destructive" },
      ),
    );
    if (reply._tag !== "Success" || !reply.value) return;
    setRemoving(true);
    const result = await update({ environmentId, input: { key: null } });
    setRemoving(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({ type: "error", title: gt`Could not remove the Apple push key` });
    }
  };
  const title = saved ? gt`Replace Apple push key` : gt`Add Apple push key`;
  const removeLabel = gt`Remove Apple push key`;
  const interactive = canManage && connected;
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={!interactive || removing}
        onClick={() => {
          if (interactive) setOpen(true);
        }}
      >
        {title}
      </Button>
      {saved && canManage ? (
        <SharedTooltipTrigger
          label={removeLabel}
          render={
            <Button
              aria-label={removeLabel}
              size="icon-sm"
              variant="ghost-destructive"
              disabled={!interactive || removing}
              onClick={() => void remove()}
            >
              <Trash2Icon />
            </Button>
          }
        />
      ) : null}
      {open && canManage ? (
        <KeyDialog environmentId={environmentId} title={title} close={() => setOpen(false)} />
      ) : null}
    </>
  );
}

function KeyDialog({
  environmentId,
  title,
  close,
}: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly close: () => void;
}) {
  const gt = useGT();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const update = useAtomCommand(setApnsKey, { reportFailure: false, reportDefect: false });
  const save = async (form: HTMLFormElement) => {
    if (!file || saving) return;
    if (file.size > 8192) {
      setFailed(true);
      return;
    }
    setFailed(false);
    setSaving(true);
    const fields = new FormData(form);
    const content = await settlePromise(() => file.text());
    if (content._tag === "Success") {
      const result = await update({
        environmentId,
        input: {
          key: {
            keyId: Redacted.make(String(fields.get("keyId"))),
            teamId: Redacted.make(String(fields.get("teamId"))),
            privateKey: Redacted.make(content.value),
          },
        },
      });
      if (result._tag === "Success") {
        close();
        return;
      }
    }
    setSaving(false);
    setFailed(true);
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving) close();
      }}
    >
      <DialogPopup>
        <form
          className="contents"
          onChange={() => setFailed(false)}
          onSubmit={(event) => {
            event.preventDefault();
            void save(event.currentTarget);
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-4">
              {failed ? (
                <Alert variant="error" size="compact">
                  <AlertDescription>
                    <T>Could not save the Apple push key. Check the file and both IDs.</T>
                  </AlertDescription>
                </Alert>
              ) : null}
              <div
                className="flex items-center justify-center gap-2 rounded-lg border border-dashed p-4"
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  if (!saving) {
                    setFailed(false);
                    setFile(event.dataTransfer.files.item(0));
                  }
                }}
              >
                <input
                  ref={input}
                  type="file"
                  accept=".p8"
                  hidden
                  onChange={(event) => {
                    setFile(event.currentTarget.files?.item(0) ?? null);
                    event.currentTarget.value = "";
                  }}
                />
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  disabled={saving}
                  onClick={() => input.current?.click()}
                >
                  {file ? <CheckIcon /> : <UploadIcon />}
                  {file ? gt`Key file selected` : gt`Choose .p8 file`}
                </Button>
                {file ? (
                  <Button
                    type="button"
                    variant="ghost-muted"
                    size="icon-sm"
                    aria-label={gt`Remove file`}
                    disabled={saving}
                    onClick={() => setFile(null)}
                  >
                    <XIcon />
                  </Button>
                ) : null}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="grid gap-1.5 text-sm">
                  <T>Key ID</T>
                  <Input
                    name="keyId"
                    type="password"
                    autoComplete="new-password"
                    pattern="[A-Z0-9]{10}"
                    maxLength={10}
                    required
                    disabled={saving}
                  />
                </label>
                <label className="grid gap-1.5 text-sm">
                  <T>Team ID</T>
                  <Input
                    name="teamId"
                    type="password"
                    autoComplete="new-password"
                    pattern="[A-Z0-9]{10}"
                    maxLength={10}
                    required
                    disabled={saving}
                  />
                </label>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>Each ID has 10 uppercase letters or digits.</T>
              </p>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!file || saving}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
