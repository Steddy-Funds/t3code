import {
  DEFAULT_SERVER_SETTINGS,
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  EnvironmentId,
  type DesktopSigningKeysState,
  type IdentityRosterSnapshot,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import type { EnvironmentPresentation } from "../../state/environments";
import { render, stubGlobal } from "../../../test/render";
import { AddPersonDialog, PinKeysDialog } from "./IdentityDialogs";
import {
  IdentitySettingsView,
  RemovalStatus,
  MissingPersonMachines,
  SignedOnlySwitch,
} from "./IdentitySettings";
import { classifySignedOnlyLock } from "./IdentitySettings.logic";

const studio = EnvironmentId.make("studio");
const box = EnvironmentId.make("box");
const fingerprint = "D83E16B94C70A2F55E0BC7199C417E02B6D358AF";

describe("Identity settings", () => {
  it("shows the full fingerprint and sends only selected eligible machines for pinning", async () => {
    const confirm = vi.fn();
    await using screen = await render(
      <PinKeysDialog
        open
        onOpenChange={() => {}}
        keys={[
          {
            fingerprint,
            keyId: fingerprint.slice(-16),
            person: "Maya Chen",
            github: "maya-chen-dev",
            publicKey: "public",
            createdAt: "2026-12-01T00:00:00.000Z",
            isDefault: true,
            projectIds: [],
          },
        ]}
        machines={[
          { environmentId: studio, label: "Studio", pinState: { kind: "not_pinned" } },
          { environmentId: box, label: "Build", pinState: { kind: "not_pinned" } },
          { environmentId: EnvironmentId.make("old"), label: "Old", pinState: { kind: "too_old" } },
          {
            environmentId: EnvironmentId.make("away"),
            label: "Away",
            pinState: { kind: "offline" },
          },
          {
            environmentId: EnvironmentId.make("guest"),
            label: "Guest",
            pinState: { kind: "no_permission" },
          },
          {
            environmentId: EnvironmentId.make("remote"),
            label: "Remote",
            pinState: { kind: "different_key", pinnedFingerprints: ["other"] },
          },
        ]}
        initialSelectedIds={[studio, box, EnvironmentId.make("guest")]}
        recovery={false}
        submitting={false}
        onConfirm={confirm}
      />,
    );
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("D83E 16B9 4C70 A2F5 5E0B")).toBeVisible();
    await expect.element(dialog.getByText("C719 9C41 7E02 B6D3 58AF")).toBeVisible();
    for (const reason of [
      "Offline",
      "Update T3 Code",
      "No permission to pin",
      "Pinned to another key",
    ]) {
      await expect.element(dialog.getByText(reason)).toBeVisible();
    }
    await expect.element(dialog.getByRole("button", { name: "Pin on 2 machines" })).toBeEnabled();
    await dialog.getByRole("checkbox", { name: "Build" }).click();
    expect(confirm).not.toHaveBeenCalled();
    await dialog.getByRole("button", { name: "Pin on 1 machine" }).click();
    expect(confirm).toHaveBeenCalledExactlyOnceWith([studio], false);
    await screen.unmount();
  });

  it("keeps Signed only off for an empty roster and requires settings:write even after pinning", async () => {
    const change = vi.fn();
    const toggle = (empty: boolean, writable: boolean) => (
      <SignedOnlySwitch
        machine="Studio"
        checked
        onChange={change}
        lock={classifySignedOnlyLock({
          connected: true,
          supportsSignedMessages: true,
          canWriteSettings: writable,
          managedPolicy: undefined,
          roster: {
            ...EMPTY_IDENTITY_ROSTER_SNAPSHOT,
            keys: empty
              ? []
              : [
                  {
                    fingerprint,
                    person: "Maya Chen",
                    github: [],
                    role: "person",
                    publicKey: "public",
                    pinnedAt: "2026-12-01T00:00:00.000Z",
                    manuallyPinned: true,
                  },
                ],
          },
        })}
      />
    );
    await using screen = await render(toggle(true, true));
    const inertSwitch = screen.container.querySelector('[role="switch"]');
    expect(inertSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(
      inertSwitch?.hasAttribute("disabled") ||
        inertSwitch?.getAttribute("aria-disabled") === "true",
    ).toBe(true);
    const reason = screen.getByRole("group");
    await expect.element(reason).toHaveAttribute("aria-description", "Pin a key here first");
    await reason.hover();
    await expect.element(page.getByText("Pin a key here first")).toBeVisible();
    await screen.rerender(toggle(false, false));
    const control = screen.getByRole("switch", { name: "Signed only on Studio" });
    await expect.element(control).toBeDisabled();
    await expect.element(control).toHaveAttribute("aria-checked", "true");
    await screen.rerender(toggle(false, true));
    await control.click();
    expect(change).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("offers a missing person only where this Mac has a trusted signer", async () => {
    const add = vi.fn();
    await using screen = await render(
      <MissingPersonMachines
        person={{
          person: "Sam Rivera",
          github: [],
          fingerprint: "other",
          publicKey: "sam",
          pinnedAt: "2026-12-05T00:00:00.000Z",
          environmentIds: [EnvironmentId.make("desk")],
          missing: [
            { environmentId: studio, label: "Studio", signingFingerprint: fingerprint },
            { environmentId: box, label: "Build", signingFingerprint: undefined },
          ],
        }}
        writable={new Set([studio, box])}
        pending={false}
        onAdd={add}
      />,
    );
    await expect.element(screen.getByText("Not on Studio")).toBeVisible();
    await expect.element(screen.getByText("Not on Build")).toBeVisible();
    expect(screen.getByRole("button").all()).toHaveLength(1);
    await screen.getByRole("button", { name: "Add Sam Rivera to Studio" }).click();
    expect(add).toHaveBeenCalledExactlyOnceWith(studio, fingerprint);
  });

  it("keeps a refused removal visible and retryable until the machine reports it", async () => {
    const retry = vi.fn();
    const status = (removed: boolean) => (
      <RemovalStatus
        fingerprint={fingerprint}
        removed={removed}
        unknown={false}
        error="Refused"
        retry={retry}
      />
    );
    await using screen = await render(status(false));
    await expect.element(screen.getByText("Still trusts 9C41 7E02 B6D3 58AF")).toBeVisible();
    await expect.element(screen.getByText("Refused")).toBeVisible();
    await screen.getByRole("button", { name: "Try again" }).click();
    expect(retry).toHaveBeenCalledOnce();
    await screen.rerender(status(true));
    await expect.element(screen.getByText("Removed 9C41 7E02 B6D3 58AF")).toBeVisible();
    expect(screen.getByRole("button").all()).toHaveLength(0);
  });
  it("retries just the Mac after Touch ID was refused, never a second server pin", async () => {
    const retry = vi.fn();
    const pin = vi.fn();
    await using screen = await render(
      <PinKeysDialog
        open
        onOpenChange={() => {}}
        keys={[]}
        machines={[
          {
            environmentId: studio,
            label: "Studio",
            pinState: { kind: "pinned", hasRecoveryBreak: false },
          },
        ]}
        initialSelectedIds={[studio]}
        recovery
        submitting={false}
        onConfirm={pin}
        retryLocalPin={retry}
      />,
    );
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("This Mac doesn’t have the key yet.")).toBeVisible();
    await dialog.getByRole("button", { name: "Try again" }).click();
    expect(retry).toHaveBeenCalledOnce();
    expect(pin).not.toHaveBeenCalled();
    await screen.unmount();
  });
  it("keeps the local key and offers retry when Touch ID is cancelled", async () => {
    const key = {
      fingerprint,
      keyId: fingerprint.slice(-16),
      person: "Maya Chen",
      github: "maya-chen-dev",
      publicKey: "public",
      createdAt: "2026-12-01T00:00:00.000Z",
      isDefault: true,
      projectIds: [],
    };
    const deleteKey = vi.fn();
    using _desktop = stubGlobal("desktopBridge", {
      identity: {
        getKeysState: async () => ({
          supported: true,
          keys: [key],
          defaultFingerprint: fingerprint,
          projectKeyOverrides: {},
        }),
        getLocalRoster: async () => ({
          ...EMPTY_IDENTITY_ROSTER_SNAPSHOT,
          keys: [
            {
              ...key,
              github: [key.github],
              role: "person",
              pinnedAt: key.createdAt,
              manuallyPinned: true,
            },
          ],
        }),
        signRosterEntry: async () => ({
          is: "failed",
          message: "Touch ID authorization was cancelled or denied.",
        }),
        deleteKey,
      },
    });
    await using screen = await render(
      <IdentitySettingsView
        environments={[]}
        projects={[]}
        accessWritableIds={new Set()}
        settingsWritableIds={new Set()}
        operateWritableIds={new Set()}
        capableConnectedEnvironments={[]}
        rosterResults={[]}
      />,
    );
    const remove = screen.getByRole("button", { name: "Remove key for maya-chen-dev" });
    await remove.click();
    const dialog = page.getByRole("alertdialog");
    await dialog.getByRole("button", { name: "Remove key" }).click();
    await expect.element(dialog.getByRole("status")).toHaveTextContent("Key kept on this Mac.");
    await expect.element(dialog.getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(deleteKey).not.toHaveBeenCalled();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.element(remove).toBeVisible();
  });

  it("requires an explicit fingerprint choice when a GitHub account has multiple signing keys", async () => {
    const addPerson = vi.fn(async () => ({ ok: true as const, followUp: null }));
    const fp1 = "4A1C90F72E85D3B60C9F71B4E6031A9D7C24B85F";
    const fp2 = "61AD08F3B2C7954E7A103FD627B8D05C91EA4F36";
    await using screen = await render(
      <AddPersonDialog
        open
        onOpenChange={() => {}}
        localKeys={[]}
        defaultSigningFingerprint={null}
        onFindKeys={async () => ({
          ok: true,
          keys: [
            {
              fingerprint: fp1,
              keyId: fp1.slice(-16),
              publicKey: "pub-1",
              canSign: true,
              emails: [],
              createdAt: "2026-12-01T00:00:00.000Z",
              expiresAt: null,
            },
            {
              fingerprint: fp2,
              keyId: fp2.slice(-16),
              publicKey: "pub-2",
              canSign: true,
              emails: [],
              createdAt: "2026-12-02T00:00:00.000Z",
              expiresAt: null,
            },
          ],
        })}
        onAddPerson={addPerson}
        onApplyToOtherMachines={async () => true}
      />,
    );
    const dialog = page.getByRole("dialog");
    await dialog.getByPlaceholder("GitHub username").fill("sam-rivera-dev");
    await dialog.getByRole("button", { name: "Find" }).click();
    await expect.element(dialog.getByText("71B4 E603 1A9D 7C24 B85F")).toBeVisible();
    await expect.element(dialog.getByText("3FD6 27B8 D05C 91EA 4F36")).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Add person" })).toBeDisabled();
    await dialog.getByText("3FD6 27B8 D05C 91EA 4F36").click();
    await expect.element(dialog.getByRole("button", { name: "Add person" })).toBeEnabled();
    await dialog.getByRole("button", { name: "Add person" }).click();
    expect(addPerson).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        username: "sam-rivera-dev",
        key: expect.objectContaining({ fingerprint: fp2 }),
      }),
    );
    await screen.unmount();
  });

  it("replaces a key via bridge.replaceKey alone, handles cancellation, and finishes pending replacements", async () => {
    const oldKey = {
      fingerprint,
      keyId: fingerprint.slice(-16),
      person: "Maya Chen",
      github: "maya-chen-dev",
      publicKey: "public-old",
      createdAt: "2026-12-01T00:00:00.000Z",
      isDefault: true,
      projectIds: [],
    };
    const nextFingerprint = "61AD08F3B2C7954E7A103FD627B8D05C91EA4F36";
    const nextKey = {
      ...oldKey,
      fingerprint: nextFingerprint,
      keyId: nextFingerprint.slice(-16),
      publicKey: "public-new",
      createdAt: "2026-12-26T01:00:00.000Z",
    };
    let state: DesktopSigningKeysState = {
      supported: true,
      keys: [oldKey],
      defaultFingerprint: fingerprint,
      projectKeyOverrides: {},
    };
    const signRosterEntry = vi.fn();
    const syncLocalRoster = vi.fn();
    const replaceKey = vi
      .fn<(fp: string) => Promise<DesktopSigningKeysState>>()
      .mockRejectedValueOnce(new Error("Touch ID authorization was cancelled or denied."))
      .mockImplementationOnce(async () => {
        state = {
          supported: true,
          keys: [{ ...oldKey, replacementPending: true }],
          defaultFingerprint: fingerprint,
          projectKeyOverrides: {},
        };
        throw new Error("Stopped halfway");
      })
      .mockImplementationOnce(async () => {
        state = {
          supported: true,
          keys: [nextKey],
          defaultFingerprint: nextFingerprint,
          projectKeyOverrides: {},
        };
        return state;
      });
    using _desktop = stubGlobal("desktopBridge", {
      identity: {
        getKeysState: async () => state,
        getLocalRoster: async () => EMPTY_IDENTITY_ROSTER_SNAPSHOT,
        replaceKey,
        signRosterEntry,
        syncLocalRoster,
      },
    });
    await using screen = await render(
      <IdentitySettingsView
        environments={[]}
        projects={[]}
        accessWritableIds={new Set()}
        settingsWritableIds={new Set()}
        operateWritableIds={new Set()}
        capableConnectedEnvironments={[]}
        rosterResults={[]}
      />,
    );
    const replaceButton = screen.getByRole("button", { name: "Replace" });
    await replaceButton.click();
    const dialog = page.getByRole("alertdialog");
    await expect
      .element(dialog.getByText("The old key signs the new one in, then is removed."))
      .toBeVisible();
    await dialog.getByRole("button", { name: "Replace key" }).click();
    await expect
      .element(dialog.getByRole("status"))
      .toHaveTextContent("Touch ID was cancelled. Key kept on this Mac.");
    expect(replaceKey).toHaveBeenCalledExactlyOnceWith(fingerprint);

    await dialog.getByRole("button", { name: "Try again" }).click();
    await expect.element(dialog.getByRole("alert")).toHaveTextContent("Stopped halfway");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.element(screen.getByText("9C41 7E02 B6D3 58AF")).toBeVisible();

    const rosterChangedEvents: Array<Event> = [];
    const onRosterChanged = (event: Event) => {
      rosterChangedEvents.push(event);
    };
    window.addEventListener("t3:local-roster-changed", onRosterChanged);
    try {
      const finishButton = screen.getByRole("button", { name: "Finish replacing" });
      await finishButton.click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Finish replacing" }).click();
      await expect.element(screen.getByText("27B8 D05C 91EA 4F36")).toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: "Copy and open GitHub" }))
        .toBeVisible();
      expect(replaceKey).toHaveBeenCalledTimes(3);
      expect(replaceKey).toHaveBeenLastCalledWith(fingerprint);
      expect(signRosterEntry).not.toHaveBeenCalled();
      expect(syncLocalRoster).not.toHaveBeenCalled();
      expect(rosterChangedEvents).toHaveLength(1);
    } finally {
      window.removeEventListener("t3:local-roster-changed", onRosterChanged);
    }
  });

  it("moves pinning from the header to unpinned rows once any machine is pinned", async () => {
    const key = {
      fingerprint,
      keyId: fingerprint.slice(-16),
      person: "Maya Chen",
      github: "maya-chen-dev",
      publicKey: "public",
      createdAt: "2026-12-01T00:00:00.000Z",
      isDefault: true,
      projectIds: [],
    };
    const makeEnv = (id: EnvironmentId, label: string): EnvironmentPresentation =>
      ({
        environmentId: id,
        label,
        connection: { phase: "connected" },
        serverConfig: {
          settings: DEFAULT_SERVER_SETTINGS,
          environment: {
            capabilities: { signedMessages: true },
            platform: { machine: "server" },
          },
        },
      }) as unknown as EnvironmentPresentation;
    const pinnedRoster: IdentityRosterSnapshot = {
      ...EMPTY_IDENTITY_ROSTER_SNAPSHOT,
      keys: [
        {
          fingerprint,
          person: "Maya Chen",
          github: ["maya-chen-dev"],
          role: "person",
          publicKey: "public",
          pinnedAt: "2026-12-01T00:00:00.000Z",
          manuallyPinned: true,
        },
      ],
    };
    const envs = [makeEnv(studio, "Studio"), makeEnv(box, "Build")];
    using _desktop = stubGlobal("desktopBridge", {
      identity: {
        getKeysState: async () => ({
          supported: true,
          keys: [key],
          defaultFingerprint: fingerprint,
          projectKeyOverrides: {},
        }),
        getLocalRoster: async () => pinnedRoster,
      },
    });
    const renderView = (studioPinned: boolean) => (
      <IdentitySettingsView
        environments={envs}
        projects={[]}
        accessWritableIds={new Set([studio, box])}
        settingsWritableIds={new Set([studio, box])}
        operateWritableIds={new Set([studio, box])}
        capableConnectedEnvironments={envs}
        rosterResults={[
          AsyncResult.success(studioPinned ? pinnedRoster : EMPTY_IDENTITY_ROSTER_SNAPSHOT),
          AsyncResult.success(EMPTY_IDENTITY_ROSTER_SNAPSHOT),
        ]}
      />
    );
    await using screen = await render(renderView(false));
    await expect.element(screen.getByRole("button", { name: "Pin on 2 machines" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Pin key" }).all()).toHaveLength(0);
    expect(screen.getByText("Key not pinned").all()).toHaveLength(0);

    await screen.rerender(renderView(true));
    expect(screen.getByRole("button", { name: /Pin on \d+ machine/u }).all()).toHaveLength(0);
    await expect.element(screen.getByText("Key not pinned")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Pin key" })).toBeVisible();
  });
});
