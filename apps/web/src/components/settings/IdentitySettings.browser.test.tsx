import { EMPTY_IDENTITY_ROSTER_SNAPSHOT, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { PinKeysDialog } from "./IdentityDialogs";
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
    const control = screen.getByRole("switch", { name: "Signed only on Studio" });
    await expect.element(control).toHaveAttribute("aria-checked", "false");
    await expect.element(control).toBeDisabled();
    await expect.element(screen.getByText("Pin a key here first")).toBeVisible();
    await screen.rerender(toggle(false, false));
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
        entry={{
          kind: "key-remove",
          person: "Maya Chen",
          github: [],
          role: "person",
          publicKey: "public",
          signedBy: fingerprint,
          armored: "signed",
          createdAt: "2026-12-01T00:00:00.000Z",
        }}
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
});
