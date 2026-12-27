import { PermissionChecklist, PermissionContinueButton } from "../permissions/PermissionChecklist";
import { usePermissionStatus } from "../permissions/usePermissionStatus";
import {
  isModifierPairShortcut,
  type DesktopSnapShotSetupAction,
  type DesktopSnapShotState,
} from "@t3tools/contracts";
import { useState, type ReactNode } from "react";
import { MacAccessibilityIcon, MacScreenRecordingIcon } from "../Icons";
import { CaptureShortcutConfig } from "./CaptureShortcutConfig";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Dialog, DialogDescription } from "../ui/dialog";
import { WizardPopup, WizardHeader, WizardPanel, WizardFooter } from "../ui/wizard";
import {
  captureSetupAccessReady,
  captureSetupBackend,
  captureSetupCheckMessage,
  captureSetupInitialStep,
  captureSetupShortcutReady,
  type CaptureSetupStep,
} from "./SnapShotSetupDialog.logic";
import { msg, T, useGT, useMessages } from "gt-react";

const GNOME_ACCESS_COPY = {
  "not-installed": {
    title: msg("Install the extension"),
    description: msg("Sign out and back in after installing the T3 Code extension."),
  },
  "restart-required": {
    title: msg("Extension installed"),
    description: msg("Save your work, then sign out and back in. Your setup will be waiting here."),
  },
  "update-required": {
    title: msg("Update the extension"),
    description: msg("Install the update, then sign out and back in."),
  },
  "extensions-disabled": {
    title: msg("Allow GNOME extensions"),
    description: msg("Open GNOME Extensions and turn on extensions, then check again."),
  },
  disabled: {
    title: msg("Enable the extension"),
    description: msg("Enable the T3 Code extension in GNOME Extensions."),
  },
  enabled: {
    title: msg("Capture is ready"),
    description: null,
  },
  unsupported: {
    title: msg("Automatic capture isn't available"),
    description: msg("Choose a window each time you open Fire and forget."),
  },
  error: {
    title: msg("Couldn't set up the extension"),
    description: msg("Check the T3 Code extension in GNOME Extensions, then try again."),
  },
};

export function SnapShotSetupDialog({
  state,
  initialStep,
  includeAccessibility,
  busy: actionBusy,
  error,
  shortcutInput,
  shortcutStatus,
  shortcutChanged,
  canSaveShortcut,
  onSaveShortcut,
  onEnable,
  onAction,
  onRefresh,
  onClose,
}: {
  state: DesktopSnapShotState;
  initialStep: CaptureSetupStep;
  includeAccessibility: boolean;
  busy: boolean;
  error: string | null;
  shortcutInput: ReactNode;
  shortcutStatus: string | null | undefined;
  shortcutChanged: boolean;
  canSaveShortcut: boolean;
  onSaveShortcut: () => Promise<boolean>;
  onEnable: () => Promise<boolean>;
  onAction: (action: DesktopSnapShotSetupAction) => Promise<void>;
  onRefresh: () => Promise<DesktopSnapShotState | undefined>;
  onClose: () => void;
}) {
  const messages = useMessages();
  const gt = useGT();
  const step = captureSetupInitialStep(state, initialStep);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState(false);
  const [configBusy, setConfigBusy] = useState(false);
  const busy = actionBusy || checking || configBusy;
  const backend = captureSetupBackend(state);
  const configShortcut = backend === "niri" || backend === "hyprland";
  const extension = state.gnomeExtension;
  const helper = backend === "hyprland" ? state.hyprlandHelper : state.kdeHelper;
  const helperBackend = backend === "kde" || backend === "hyprland";
  const installHelper = backend === "hyprland" ? "install-hyprland-helper" : "install-kde-helper";
  const removeHelper = backend === "hyprland" ? "remove-hyprland-helper" : "remove-kde-helper";
  const accessReady = captureSetupAccessReady(state);
  const permissionStatus = usePermissionStatus(
    async () => {
      const refreshed = await onRefresh();
      if (!refreshed?.macPermissions) throw new Error("Permission status unavailable");
      return refreshed.macPermissions;
    },
    state.macPermissions ?? { screenRecording: false, accessibility: false },
    Boolean(state.macPermissions) && step === "access" && !busy,
  );
  const macPermissions = state.macPermissions ? permissionStatus.status : undefined;
  const macPermissionsReady =
    !macPermissions ||
    permissionStatus.isReady(
      includeAccessibility ? ["screenRecording", "accessibility"] : ["screenRecording"],
    );
  const shortcutReady = captureSetupShortcutReady(state, shortcutChanged);
  const install = extension?.status === "not-installed" || extension?.status === "update-required";
  const enable = extension?.status === "disabled";
  const checkAgain = async () => {
    if (busy) return;
    setChecking(true);
    setChecked(false);
    const refreshed = await onRefresh().finally(() => setChecking(false));
    setChecked(refreshed !== undefined);
  };
  const accessCopy =
    state.message && !macPermissions
      ? {
          title: gt`Let's try that again`,
          description: gt`Couldn't check screenshot access. Try again.`,
        }
      : backend === "gnome" && extension
        ? extension.status === "enabled" && !accessReady
          ? {
              title: gt`Check capture access`,
              description: gt`The extension isn't ready yet. Try again in a moment.`,
            }
          : {
              title: messages(GNOME_ACCESS_COPY[extension.status].title),
              description:
                extension.status === "enabled"
                  ? null
                  : messages(GNOME_ACCESS_COPY[extension.status].description),
            }
        : helperBackend
          ? helper?.status === "ready"
            ? {
                title: gt`Capture is ready`,
                description: null,
              }
            : helper?.status === "error"
              ? {
                  title: gt`Let's fix capture access`,
                  description: gt`Try reinstalling the capture helper, then check again.`,
                }
              : {
                  title:
                    helper?.status === "update-required"
                      ? gt`Update the capture helper`
                      : gt`Allow screenshots`,
                  description: gt`Install the bundled helper to take screenshots of other apps.`,
                }
          : backend === "niri"
            ? {
                title: gt`Capture is ready`,
                description: null,
              }
            : backend === "picker"
              ? {
                  title: gt`Choose a window each time`,
                  description: gt`Your desktop doesn't support automatic capture. You'll choose the window to capture instead.`,
                }
              : {
                  title:
                    macPermissions?.screenRecording && !macPermissionsReady
                      ? gt`Include app text`
                      : gt`Allow screenshots`,
                  description:
                    backend === "portal"
                      ? gt`Your desktop may ask for permission when you first capture.`
                      : macPermissions
                        ? macPermissionsReady
                          ? gt`If macOS asks to bypass its window picker, choose Allow.`
                          : null
                        : gt`Allow access when prompted to start capturing windows.`,
                };
  const title = step === "access" ? accessCopy.title : gt`Shortcut for other apps`;
  const description = step === "access" ? accessCopy.description : null;
  const canDisableExtension =
    step === "access" && backend === "gnome" && extension?.status === "enabled";
  const canRemoveHelper = step === "access" && helperBackend && helper?.status !== "not-installed";
  const details = [
    ...new Set(
      [
        error,
        ...(step === "access"
          ? [
              state.message,
              backend === "gnome" &&
              (extension?.status === "error" || extension?.status === "unsupported")
                ? extension.message
                : null,
              helperBackend && helper?.status === "error" ? helper.message : null,
            ]
          : []),
      ].filter((detail) => detail !== null),
    ),
  ];

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <WizardPopup showCloseButton={!busy}>
        <WizardHeader title={title} />
        <WizardPanel>
          <div className="space-y-4 text-sm">
            {description ? <DialogDescription>{description}</DialogDescription> : null}
            {step === "access" ? (
              <>
                <p
                  role="status"
                  aria-atomic="true"
                  className={
                    checked && !busy && !error ? "text-xs text-muted-foreground" : "sr-only"
                  }
                >
                  {checked && !busy && !error ? captureSetupCheckMessage(state, messages) : null}
                </p>
                {macPermissions ? (
                  <PermissionChecklist
                    busy={busy}
                    permissions={[
                      {
                        id: "screenRecording",
                        icon: <MacScreenRecordingIcon className="size-8 shrink-0 drop-shadow-sm" />,
                        title: gt`Screen Recording`,
                        granted: macPermissions.screenRecording,
                        onAllow: () => void onAction("allow-screen-recording"),
                      },
                      {
                        id: "accessibility",
                        icon: <MacAccessibilityIcon className="size-8 shrink-0 drop-shadow-sm" />,
                        title: includeAccessibility
                          ? gt`Accessibility`
                          : gt`Accessibility (optional)`,
                        granted: macPermissions.accessibility,
                        onAllow: () => void onAction("allow-accessibility"),
                      },
                    ]}
                  />
                ) : null}
                {permissionStatus.error && macPermissions ? (
                  <p role="status" className="text-xs text-muted-foreground">
                    {permissionStatus.error}
                  </p>
                ) : null}
                {helperBackend && helper?.status === "error" ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void onAction(installHelper)}
                  >
                    <T>Reinstall helper</T>
                  </Button>
                ) : null}
              </>
            ) : configShortcut ? (
              <CaptureShortcutConfig
                state={state}
                disabled={actionBusy || checking}
                onBusyChange={setConfigBusy}
                onSaved={onRefresh}
                onComplete={async () => onClose()}
              />
            ) : (
              <div className="space-y-3">
                {shortcutInput}
                {shortcutStatus ? (
                  <p className="text-xs text-muted-foreground" role="status">
                    {shortcutStatus}
                  </p>
                ) : null}
                {!shortcutChanged &&
                !state.shortcutRegistered &&
                !state.shortcutPending &&
                state.shortcutCanRetry !== false &&
                !isModifierPairShortcut(state.shortcut) ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => void onAction("retry-shortcut")}
                  >
                    {state.mode === "portal" ? gt`Shortcut permissions` : gt`Try again`}
                  </Button>
                ) : null}
              </div>
            )}
            {error ? (
              <p role="alert" className="text-destructive">
                <T>Couldn't finish this step. Try again or check Advanced for help.</T>
              </p>
            ) : null}
            {details.length > 0 || canDisableExtension || canRemoveHelper ? (
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer">
                  <T>Advanced</T>
                </summary>
                <div className="mt-3 space-y-3">
                  {details.map((detail) => (
                    <p key={detail} className="break-words">
                      {detail}
                    </p>
                  ))}

                  {canDisableExtension ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void onAction("disable-extension")}
                    >
                      <T>Disable extension</T>
                    </Button>
                  ) : null}
                  {canRemoveHelper ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void onAction(removeHelper)}
                    >
                      <T>Remove capture helper</T>
                    </Button>
                  ) : null}
                </div>
              </details>
            ) : null}
          </div>
        </WizardPanel>
        <WizardFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            <T>Close</T>
          </Button>
          {step === "access" ? (
            helperBackend && !accessReady && helper?.status !== "ready" ? (
              <Button
                disabled={busy}
                aria-busy={busy}
                onClick={() =>
                  void (helper?.status === "error" ? checkAgain() : onAction(installHelper))
                }
              >
                {checking
                  ? gt`Checking…`
                  : busy
                    ? gt`Installing…`
                    : helper?.status === "error"
                      ? gt`Check again`
                      : helper?.status === "update-required"
                        ? gt`Update helper`
                        : gt`Install helper`}
              </Button>
            ) : backend === "gnome" && !accessReady && extension?.status !== "enabled" ? (
              <Button
                disabled={busy}
                aria-busy={checking}
                onClick={() =>
                  void (install
                    ? onAction("install-extension")
                    : enable
                      ? onAction("enable-extension")
                      : checkAgain())
                }
              >
                {checking
                  ? gt`Checking…`
                  : busy
                    ? install
                      ? gt`Installing…`
                      : enable
                        ? gt`Enabling…`
                        : gt`Working…`
                    : install
                      ? extension?.status === "update-required"
                        ? gt`Update extension`
                        : gt`Install extension`
                      : enable
                        ? gt`Enable extension`
                        : gt`Check again`}
              </Button>
            ) : (
              <SharedTooltipTrigger
                render={
                  <span className="inline-flex" tabIndex={macPermissionsReady ? undefined : 0} />
                }
                disabled={macPermissionsReady}
                label={
                  macPermissions?.screenRecording
                    ? gt`Allow Accessibility to test with app text.`
                    : gt`Allow Screen Recording to test a screenshot.`
                }
              >
                <PermissionContinueButton
                  ready={macPermissionsReady}
                  busy={busy}
                  onClick={async () => {
                    if (await onEnable()) onClose();
                  }}
                >
                  {busy
                    ? gt`Working…`
                    : macPermissions
                      ? gt`Test screenshot`
                      : backend === "direct"
                        ? gt`Allow capture`
                        : !accessReady && !macPermissions
                          ? gt`Try again`
                          : gt`Done`}
                </PermissionContinueButton>
              </SharedTooltipTrigger>
            )
          ) : !configShortcut ? (
            <Button
              disabled={busy || (shortcutChanged ? !canSaveShortcut : !shortcutReady)}
              onClick={async () => {
                if (!shortcutChanged || (await onSaveShortcut())) onClose();
              }}
            >
              {busy ? gt`Saving…` : shortcutChanged ? gt`Save` : gt`Done`}
            </Button>
          ) : null}
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}
