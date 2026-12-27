import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettingsPatch,
  type DesktopSnapShotShortcutAvailability,
  type DesktopSnapShotSetupAction,
  type SnapShotShortcut,
} from "@t3tools/contracts";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { useContext, useRef, useState, type ReactNode } from "react";
import { msg, T, useGT, useMessages } from "gt-react";
import { CircleAlertIcon } from "lucide-react";
import { SnapShotShortcutKeys } from "../desktop/SnapShotShortcutKeys";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

import { useClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { getDesktopSnapShotBridge } from "../../lib/desktopSnapShot";
import {
  saveSnapShotSetupResume,
  clearSnapShotSetupResume,
  readSnapShotSetupResume,
} from "../../lib/snapShotSetupResume";
import { sameSnapShotShortcut, snapShotKeybindingConflict } from "../../lib/snapShotShortcut";
import {
  desktopSnapShotAtom,
  refreshDesktopSnapShotState,
  snapShotSetupError,
  type SnapShotSetupError,
} from "../../state/desktopSnapShot";
import { toastManager } from "../ui/toast";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { commandLabel } from "./KeybindingsSettings.logic";
import { needsScreenshotSetup, needsWaylandShortcut } from "./SnapShotSettings.logic";
import { fireUsesShiftPair } from "../code/pickers/doubleShift";
import { FireRoutingSettings } from "./FireRoutingSettings";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SnapShotSetupDialog } from "./SnapShotSetupDialog";
import { useSnapShotShortcutRecorder } from "./useSnapShotShortcutRecorder";
import { captureSetupAccessReady, type CaptureSetupStep } from "./SnapShotSetupDialog.logic";

type ShortcutCheck =
  | { readonly status: "idle"; readonly availability: null }
  | {
      readonly status: "checking";
      readonly availability: null;
      readonly shortcut: SnapShotShortcut;
      readonly savedShortcut: SnapShotShortcut;
    }
  | {
      readonly status: "checked";
      readonly shortcut: SnapShotShortcut;
      readonly savedShortcut: SnapShotShortcut;
      readonly availability: DesktopSnapShotShortcutAvailability;
    };

function CaptureControls({ status, children }: { status: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-8 w-full min-w-0 items-center justify-end gap-1 @min-[32rem]/settings-row:gap-2">
      {status ? (
        <span className="me-auto min-w-0 max-w-60 text-pretty text-xs text-muted-foreground @min-[32rem]/settings-row:text-end">
          {status}
        </span>
      ) : null}
      {children}
    </div>
  );
}

export function FireAndForgetSettings() {
  const messages = useMessages();
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useClientSettings((current) => ({
    fireFromOtherApps: current.fireFromOtherApps,
    fireScreenshot: current.fireScreenshot,
    fireReminderAt: current.fireReminderAt,
    snapShotIncludeAccessibility: current.snapShotIncludeAccessibility,
    snapShotShortcut: current.snapShotShortcut,
  }));
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const bridge = getDesktopSnapShotBridge();
  const registry = useContext(RegistryContext);
  const { state, refreshError: failure } = useAtomValue(desktopSnapShotAtom);
  const refreshError =
    failure &&
    snapShotSetupError(messages(msg("Couldn't check capture setup")), failure.cause, messages);
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupError, setSetupError] = useState<SnapShotSetupError | null>(null);
  const [resume] = useState(readSnapShotSetupResume);
  const [chosenWizard, setWizard] = useState<CaptureSetupStep | null>();
  const wizard =
    chosenWizard !== undefined ? chosenWizard : state?.macPermissions && resume ? "access" : null;
  const reportSetupError = (title: string, error: unknown) => {
    const report = snapShotSetupError(title, error, messages);
    setSetupError(report);
    if (!wizard)
      toastManager.add({ type: "error", title: report.title, description: report.message });
  };
  const refreshState = () =>
    refreshDesktopSnapShotState(registry, (error) =>
      reportSetupError(gt`Couldn't check capture setup`, error),
    );
  const [candidate, setCandidate] = useState<SnapShotShortcut>(settings.snapShotShortcut);
  const [latestShortcutCheck, setShortcutCheck] = useState<ShortcutCheck>({
    status: "idle",
    availability: null,
  });
  const savedShortcut = settings.snapShotShortcut;
  const shortcutCheck: ShortcutCheck =
    latestShortcutCheck.status === "idle" ||
    (sameSnapShotShortcut(latestShortcutCheck.shortcut, candidate) &&
      sameSnapShotShortcut(latestShortcutCheck.savedShortcut, savedShortcut))
      ? latestShortcutCheck
      : { status: "idle", availability: null };
  const shortcutCheckIdRef = useRef(0);
  const shortcutChanged = !sameSnapShotShortcut(candidate, savedShortcut);
  const managedShortcut = state?.linuxBackend === "niri" || state?.linuxBackend === "hyprland";
  const global = Boolean(bridge && settings.fireFromOtherApps);
  const needsShortcut = global && state && needsWaylandShortcut(state);
  const needsAccess =
    settings.fireScreenshot &&
    state &&
    needsScreenshotSetup(state, settings.snapShotIncludeAccessibility);
  const screenshotUnavailable = state?.mode === "unavailable";
  const textUnavailable =
    screenshotUnavailable ||
    state?.linuxBackend === "picker" ||
    state?.linuxBackend === "screenshot-portal";
  const candidateConflict = shortcutChanged
    ? snapShotKeybindingConflict(candidate, keybindings)
    : null;
  const invalidShortcut =
    candidateConflict !== null || shortcutCheck.availability?.available === false;
  const canSaveShortcut =
    shortcutChanged && candidateConflict === null && shortcutCheck.availability?.available === true;
  const setup = async (action: DesktopSnapShotSetupAction) => {
    if (!bridge || setupBusy) return;
    setSetupBusy(true);
    setSetupError(null);
    const result = await settlePromise(async () => {
      if (
        state?.macPermissions &&
        wizard &&
        (action === "allow-screen-recording" || action === "allow-accessibility")
      ) {
        saveSnapShotSetupResume(settings.fireScreenshot);
      }
      await bridge.setupSnapShot(action);
      await refreshState();
    });
    if (result._tag === "Failure") {
      reportSetupError(
        action === "retry-shortcut"
          ? gt`Couldn't open shortcut permissions`
          : gt`Couldn't complete capture setup`,
        Cause.squash(result.cause),
      );
    }
    setSetupBusy(false);
  };

  const [renderedSavedShortcut, setRenderedSavedShortcut] = useState(savedShortcut);
  if (!sameSnapShotShortcut(renderedSavedShortcut, savedShortcut)) {
    setRenderedSavedShortcut(savedShortcut);
    setCandidate(savedShortcut);
    setShortcutCheck({ status: "idle", availability: null });
  }

  const save = async (patch: ClientSettingsPatch) => {
    setSetupError(null);
    try {
      await updateClientSettings(patch);
      return await refreshState();
    } catch (error) {
      reportSetupError(gt`Couldn't save settings`, error);
    }
  };

  const checkShortcut = async (shortcut: SnapShotShortcut) => {
    const checkId = ++shortcutCheckIdRef.current;
    setCandidate(shortcut);
    const conflict = snapShotKeybindingConflict(shortcut, keybindings);
    if (conflict) return;
    if (!bridge || (global && managedShortcut)) {
      setShortcutCheck({
        status: "checked",
        availability: { available: true, message: null },
        shortcut,
        savedShortcut,
      });
      return;
    }
    setShortcutCheck({ status: "checking", availability: null, shortcut, savedShortcut });
    try {
      const availability = await bridge.checkSnapShotShortcut(shortcut);
      if (checkId === shortcutCheckIdRef.current) {
        setShortcutCheck({ status: "checked", availability, shortcut, savedShortcut });
      }
    } catch (error) {
      if (checkId !== shortcutCheckIdRef.current) return;
      setShortcutCheck({
        status: "checked",
        shortcut,
        savedShortcut,
        availability: {
          available: false,
          message:
            error instanceof Error
              ? (thrownErrorMessage(error, messages) ?? error.message)
              : gt`Could not check this shortcut.`,
        },
      });
    }
  };

  const {
    recording,
    hint: recordingHint,
    stopRecording,
    input: shortcutInput,
  } = useSnapShotShortcutRecorder({
    shortcut: candidate,
    shortcutLabel:
      global && !managedShortcut && !shortcutChanged ? state?.shortcutLabel : undefined,
    disabled: setupBusy,
    invalid: invalidShortcut,
    allowModifierPairs: wizard !== "shortcut" || state?.mode !== "portal",
    onRecord: (shortcut) => void checkShortcut(shortcut),
    onStart: () => {
      shortcutCheckIdRef.current++;
      setShortcutCheck({ status: "idle", availability: null });
    },
    onError: (message) =>
      setShortcutCheck({
        status: "checked",
        shortcut: candidate,
        savedShortcut,
        availability: { available: false, message },
      }),
  });

  const shortcutStatus = recording
    ? recordingHint
    : candidateConflict
      ? gt`T3 Code already uses this for “${{ command: commandLabel(candidateConflict, messages) }}”.`
      : shortcutCheck.status === "checking"
        ? gt`Checking shortcut…`
        : shortcutCheck.availability?.available === false
          ? shortcutCheck.availability.message
          : null;

  const shortcutField = (
    <span className="inline-flex items-center gap-2">
      <span
        className={
          invalidShortcut && !recording
            ? "inline-flex rounded-(--control-radius) ring-1 ring-destructive"
            : "inline-flex"
        }
      >
        {shortcutInput}
      </span>
      {invalidShortcut && !recording ? (
        <CircleAlertIcon className="size-4 text-destructive" aria-hidden />
      ) : null}
    </span>
  );

  const resetShortcut = () => {
    stopRecording();
    shortcutCheckIdRef.current++;
    setCandidate(savedShortcut);
    setShortcutCheck({ status: "idle", availability: null });
  };

  const openSetup = (step: CaptureSetupStep) => {
    if (!state || setupBusy) return;
    resetShortcut();
    setSetupError(null);
    setWizard(step);
  };

  const verifyAccess = async () => {
    if (setupBusy) return false;
    setSetupBusy(true);
    setSetupError(null);
    const verified = await settlePromise(async () => {
      if (state?.macPermissions) {
        saveSnapShotSetupResume(settings.fireScreenshot);
        await bridge?.setupSnapShot("test-mac-capture");
      }
      const nextState = await refreshState();
      return nextState !== undefined && captureSetupAccessReady(nextState);
    });
    setSetupBusy(false);
    if (verified._tag === "Success") return verified.value;
    reportSetupError(gt`Couldn't verify capture access`, Cause.squash(verified.cause));
    return false;
  };

  const closeSetup = () => {
    resetShortcut();
    setSetupError(null);
    clearSnapShotSetupResume();
    setWizard(null);
  };

  const saveShortcut = async () => {
    if (!canSaveShortcut || setupBusy) return false;
    setSetupBusy(true);
    const saved = await save({ snapShotShortcut: candidate }).finally(() => setSetupBusy(false));
    return Boolean(saved?.shortcutRegistered || saved?.shortcutPending);
  };

  const shortcutIssue =
    !global || !state || state.shortcutRegistered || state.shortcutPending || managedShortcut
      ? null
      : state.shortcutMessage;
  const canConfigureShortcut =
    global && state?.mode === "portal" && (needsShortcut || managedShortcut || shortcutIssue);
  const screenDenied = state?.macPermissions?.screenRecording === false;
  const appTextDenied =
    needsAccess && !screenDenied && state?.macPermissions?.accessibility === false;
  const screenshotStatus = refreshError
    ? refreshError.title
    : screenshotUnavailable
      ? state.message
      : settings.fireScreenshot && screenDenied
        ? gt`Screen Recording is off.`
        : needsAccess && state.mode === "portal"
          ? state.gnomeExtension
            ? gt`GNOME needs its capture extension.`
            : state.kdeHelper || state.hyprlandHelper
              ? gt`The capture helper needs setup.`
              : gt`Couldn't check screenshot access.`
          : undefined;
  const appTextDisabledReason = !settings.fireScreenshot
    ? gt`Turn on Screenshot to include app text.`
    : textUnavailable
      ? gt`This desktop can't include app text.`
      : null;
  const accessButton =
    needsAccess ||
    (state?.mode === "portal" &&
      (state.gnomeExtension || state.kdeHelper || state.hyprlandHelper)) ? (
      <Button size="xs" variant="outline" disabled={setupBusy} onClick={() => openSetup("access")}>
        {needsAccess ? (state?.macPermissions ? gt`Allow` : gt`Set up`) : gt`Manage`}
      </Button>
    ) : null;
  const reminder = settings.fireReminderAt;
  const [lastReminder, setLastReminder] = useState(DEFAULT_CLIENT_SETTINGS.fireReminderAt);

  return (
    <SettingsPageContainer
      searchTargetFallbacks={{
        "snap-shot": "fire-and-forget",
        "snap-shot-enabled": "fire-screenshot",
        "snap-shot-shortcut": "fire-shortcut",
        "snap-shot-accessibility": "fire-app-text",
      }}
    >
      <SettingsSection id="fire-and-forget" title={gt`Fire and forget`}>
        <SettingsRow
          {...setting("fire-shortcut")}
          description={
            fireUsesShiftPair(settings)
              ? gt`To open the command palette by tapping Shift twice, choose another shortcut here.`
              : undefined
          }
          control={
            <div className="flex min-w-0 flex-col gap-1.5 @min-[32rem]/settings-row:max-w-80">
              <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
                {wizard === "shortcut" ? (
                  <SnapShotShortcutKeys shortcut={savedShortcut} />
                ) : (
                  shortcutField
                )}
                {shortcutChanged && !wizard ? (
                  <>
                    <Button
                      size="xs"
                      disabled={!canSaveShortcut || setupBusy || recording}
                      onClick={() => void saveShortcut()}
                    >
                      {setupBusy ? gt`Saving…` : gt`Save`}
                    </Button>
                    <Button size="xs" variant="ghost" disabled={setupBusy} onClick={resetShortcut}>
                      <T>Cancel</T>
                    </Button>
                  </>
                ) : null}
              </div>
              {shortcutStatus && !wizard ? (
                <span
                  role={invalidShortcut ? "alert" : "status"}
                  className={
                    invalidShortcut ? "text-xs text-destructive" : "text-xs text-muted-foreground"
                  }
                >
                  {shortcutStatus}
                </span>
              ) : null}
            </div>
          }
        />
        {bridge ? (
          <>
            <SettingsRow
              {...setting("fire-from-other-apps")}
              control={
                <CaptureControls
                  status={
                    needsShortcut
                      ? gt`This desktop needs another shortcut outside T3 Code.`
                      : shortcutIssue
                  }
                >
                  {canConfigureShortcut ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={setupBusy}
                      onClick={() => openSetup("shortcut")}
                    >
                      {needsShortcut || shortcutIssue ? gt`Set up` : gt`Change shortcut`}
                    </Button>
                  ) : null}
                  <Switch
                    aria-label={setting("fire-from-other-apps").title}
                    checked={settings.fireFromOtherApps}
                    disabled={setupBusy}
                    onCheckedChange={(fireFromOtherApps) => {
                      resetShortcut();
                      void save({ fireFromOtherApps });
                    }}
                  />
                </CaptureControls>
              }
            />
            <SettingsRow
              {...setting("fire-screenshot")}
              control={
                <CaptureControls status={screenshotStatus}>
                  {refreshError ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={setupBusy}
                      onClick={() => void refreshState()}
                    >
                      <T>Try again</T>
                    </Button>
                  ) : appTextDenied ? null : (
                    accessButton
                  )}
                  <Switch
                    aria-label={setting("fire-screenshot").title}
                    checked={settings.fireScreenshot && !screenshotUnavailable}
                    disabled={setupBusy || screenshotUnavailable}
                    onCheckedChange={(fireScreenshot) => void save({ fireScreenshot })}
                  />
                </CaptureControls>
              }
            />
            <SettingsRow
              {...setting("fire-app-text")}
              control={
                <CaptureControls
                  status={
                    settings.fireScreenshot && textUnavailable && !screenshotUnavailable
                      ? gt`This desktop only provides a screenshot.`
                      : appTextDenied
                        ? gt`Accessibility is off.`
                        : undefined
                  }
                >
                  {appTextDenied && !refreshError ? accessButton : null}
                  <SharedTooltipTrigger
                    render={
                      <span
                        className="inline-flex"
                        tabIndex={appTextDisabledReason ? 0 : undefined}
                      />
                    }
                    disabled={!appTextDisabledReason}
                    label={appTextDisabledReason}
                  >
                    <Switch
                      aria-label={setting("fire-app-text").title}
                      checked={
                        settings.snapShotIncludeAccessibility &&
                        !textUnavailable &&
                        settings.fireScreenshot
                      }
                      disabled={setupBusy || !!appTextDisabledReason}
                      onCheckedChange={(snapShotIncludeAccessibility) =>
                        void save({ snapShotIncludeAccessibility })
                      }
                    />
                  </SharedTooltipTrigger>
                </CaptureControls>
              }
            />
          </>
        ) : null}
        <SettingsRow
          {...setting("fire-reminder")}
          control={
            <>
              {reminder !== null ? (
                <Input
                  nativeInput
                  size="sm"
                  type="time"
                  className="w-32"
                  aria-label={gt`Daily mail time`}
                  value={reminder}
                  onChange={(event) => {
                    const time = event.target.value;
                    if (time && event.target.validity.valid) void save({ fireReminderAt: time });
                  }}
                />
              ) : null}
              <Switch
                aria-label={setting("fire-reminder").title}
                checked={reminder !== null}
                onCheckedChange={(checked) => {
                  if (reminder !== null) setLastReminder(reminder);
                  void save({ fireReminderAt: checked ? lastReminder : null });
                }}
              />
            </>
          }
        />
        <FireRoutingSettings onSelect={(fireEnvironmentId) => void save({ fireEnvironmentId })} />
      </SettingsSection>
      {wizard && state ? (
        <SnapShotSetupDialog
          state={state}
          initialStep={wizard}
          includeAccessibility={settings.snapShotIncludeAccessibility}
          busy={setupBusy}
          error={(setupError ?? refreshError)?.message ?? null}
          shortcutInput={shortcutField}
          shortcutStatus={shortcutStatus}
          shortcutChanged={shortcutChanged}
          canSaveShortcut={canSaveShortcut && !recording}
          onSaveShortcut={saveShortcut}
          onEnable={verifyAccess}
          onAction={setup}
          onRefresh={refreshState}
          onClose={closeSetup}
        />
      ) : null}
    </SettingsPageContainer>
  );
}
