import { RegistryContext } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  EnvironmentId,
  ProjectId,
  type AuthEnvironmentScope,
  type IdentityRosterSnapshot,
  type ServerConfig,
  type SignedRosterEntry,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Linking } from "react-native";
import { describe, expect, it, vi } from "vite-plus/test";

import * as AppText from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import * as Menu from "../../components/ui/Menu";
import * as Switch from "../../components/ui/ThemedSwitch";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import * as OpenPgp from "../../identity/openPgp";
import {
  MobileSigningKeyError,
  mobileSigningKeys,
  mobileSigningProjectKey,
  type MobileSigningKeyInfo,
  type MobileSigningKeysState,
} from "../../identity/signingKeys";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentProjects } from "../../state/projects";
import { identityEnvironment, serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { AppearancePreferencesProvider } from "./appearance/AppearancePreferencesProvider";
import { SettingsEnvironmentFilterProvider } from "./settings-environment-filter";
import { SettingsIdentityRouteScreen } from "./SettingsIdentityRouteScreen";

const mac = EnvironmentId.make("Mac");
const linux = EnvironmentId.make("Linux");
const projectId = ProjectId.make("shared-project");
const key: MobileSigningKeyInfo = {
  fingerprint: "AB".repeat(20),
  keyId: "AB".repeat(8),
  github: "maya",
  person: "Maya",
  requireAuthentication: false,
  publicKey: "public",
  createdAt: "2026-12-01T00:00:00.000Z",
};
const other = {
  ...key,
  github: "sam",
  person: "Sam",
  publicKey: "other",
  fingerprint: "CD".repeat(20),
};
const ready: MobileSigningKeysState = {
  keys: [key],
  supported: true,
  biometricAvailable: true,
  defaultFingerprint: key.fingerprint,
  pendingProofs: [],
  projectKeyOverrides: {},
};

const addSam: SignedRosterEntry = {
  kind: "key-add",
  role: "person",
  github: [other.github],
  person: other.person,
  publicKey: other.publicKey,
  signedBy: key.fingerprint,
  armored: "signed endorsement",
  createdAt: "2026-12-03T00:00:00.000Z",
};
const revokeMaya: SignedRosterEntry = {
  ...addSam,
  kind: "key-remove",
  person: key.person,
  github: [key.github],
  publicKey: key.publicKey,
  armored: "signed removal",
  createdAt: "2026-12-04T00:00:00.000Z",
};

function pinned(person: MobileSigningKeyInfo): IdentityRosterSnapshot {
  const shared = {
    person: person.person,
    role: "person" as const,
    github: [person.github],
    publicKey: person.publicKey,
  };
  return {
    ...EMPTY_IDENTITY_ROSTER_SNAPSHOT,
    keys: [
      {
        ...shared,
        pinnedAt: person.createdAt,
        manuallyPinned: true,
        fingerprint: person.fingerprint,
      },
    ],
    log: [
      {
        ...shared,
        kind: "key-add",
        pinned: true,
        createdAt: person.createdAt,
        signedBy: null,
        armored: null,
      },
    ],
  };
}

async function open(
  options: {
    readonly state?: MobileSigningKeysState | "error" | "loading";
    readonly roster?: IdentityRosterSnapshot;
    readonly scopes?: readonly AuthEnvironmentScope[];
    readonly managed?: boolean;
    readonly offlineHost?: boolean;
    readonly linuxRoster?: IdentityRosterSnapshot;
  } = {},
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const state = options.state ?? ready;
  const keyResult: Atom.Type<typeof mobileSigningKeys.stateAtom> =
    state === "loading"
      ? AsyncResult.initial()
      : state === "error"
        ? AsyncResult.failure(Cause.fail(new MobileSigningKeyError({ code: "storage" })))
        : AsyncResult.success(state);
  using _keyRead = vi.spyOn(mobileSigningKeys.stateAtom, "read").mockReturnValue(keyResult);
  const registry = AtomRegistry.make();
  registry.mount(mobileSigningKeys.stateAtom);
  const holds = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
  };
  holds(connectionAtomRuntime.layer, Layer.effectDiscard(Effect.never) as never);
  holds(mobilePreferencesAtom, AsyncResult.success({}));
  const environments = options.offlineHost || options.linuxRoster ? [mac, linux] : [mac];
  holds(environmentCatalog.catalogValueAtom, {
    isReady: true,
    entries: new Map(
      environments.map(
        (id) =>
          [
            id,
            {
              target: new PrimaryConnectionTarget({
                environmentId: id,
                label: id,
                httpBaseUrl: `https://${id.toLowerCase()}.test`,
                wsBaseUrl: `wss://${id.toLowerCase()}.test`,
              }),
              enabled: true,
              profile: Option.none(),
            },
          ] as const,
      ),
    ),
  });
  for (const id of environments) {
    const roster = id === mac ? options.roster : options.linuxRoster;
    holds(
      environmentCatalog.stateAtom(id),
      AsyncResult.success({
        ...AVAILABLE_CONNECTION_STATE,
        phase: roster ? "connected" : "connecting",
      }),
    );
    holds(serverEnvironment.configValueAtom(id), {
      environment: {
        environmentId: id,
        label: id,
        capabilities: { signedMessages: true },
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "1.0",
      },
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [],
      ...(options.managed
        ? { managedPolicy: { organization: "Acme", lockedSettings: ["signedMessagesOnly"] } }
        : {}),
    } as unknown as ServerConfig);
    holds(serverEnvironment.connectedProvidersAtom(id), []);
    holds(
      environmentSession.sessionStateAtom(id),
      AsyncResult.success({
        authenticated: true,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["bearer-access-token"],
          sessionCookieName: "session",
        },
        scopes: options.scopes ?? [
          AuthAccessWriteScope,
          AuthOrchestrationOperateScope,
          AuthOrchestrationReadScope,
          AuthSettingsWriteScope,
        ],
      }),
    );
    if (roster)
      holds(identityEnvironment.roster(id), AsyncResult.success(roster, { waiting: true }));
  }
  holds(
    environmentProjects.projectsAtom,
    environments.map((environmentId) => ({
      environmentId,
      id: projectId,
      title: "Work",
      workspaceRoot: "/work",
      defaultModelSelection: null,
      scripts: [],
      createdAt: key.createdAt,
      updatedAt: key.createdAt,
    })),
  );
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <AppearancePreferencesProvider>
          <SettingsEnvironmentFilterProvider open>
            <SettingsIdentityRouteScreen />
          </SettingsEnvironmentFilterProvider>
        </AppearancePreferencesProvider>
      </RegistryContext>,
    ),
  );
  const byLabel = (label: string) => {
    const button = [...container.querySelectorAll<HTMLElement>("[aria-label]")].find(
      (element) => element.getAttribute("aria-label")?.split(", ")[0] === label,
    );
    if (!button) throw new Error(`Missing ${label} in ${container.textContent}`);
    return button;
  };
  return {
    text: () => container.textContent!,
    byLabel,
    refreshKeys: (waiting: boolean) =>
      act(async () => {
        registry
          .ensureNode(mobileSigningKeys.stateAtom)
          .setInitialValue(AsyncResult.success(ready, { waiting }));
      }),
    press: (label: string) => act(async () => byLabel(label).click()),
    enter: (label: string, value: string) =>
      act(async () => {
        const input = byLabel(label) as HTMLInputElement;
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }),
    [Symbol.asyncDispose]: async () => {
      await act(async () => root.unmount());
      registry.dispose();
      container.remove();
      vi.unstubAllGlobals();
    },
  };
}

function nativeInputs() {
  const text = vi
    .spyOn(AppText, "AppTextInput")
    .mockImplementation((props) => (
      <input
        aria-label={props.accessibilityLabel}
        value={props.value}
        onInput={(e) => props.onChangeText?.(e.currentTarget.value)}
      />
    ));
  const toggle = vi
    .spyOn(Switch, "ThemedSwitch")
    .mockImplementation((props) => (
      <button
        aria-label={props.accessibilityLabel}
        disabled={props.disabled}
        aria-checked={props.value}
        onClick={() => props.onValueChange?.(!props.value)}
      />
    ));
  return {
    [Symbol.dispose]() {
      text.mockRestore();
      toggle.mockRestore();
    },
  };
}

describe("Settings Identity", () => {
  it("shows unsigned messages by default and labels each host when there are several", async () => {
    await using single = await open({ roster: pinned(key) });
    expect(single.text().match(/Unsigned messages/g)).toHaveLength(1);
    expect(single.text()).not.toContain("Unsigned messages —");
    await using multiple = await open({ roster: pinned(key), linuxRoster: pinned(other) });
    expect(multiple.text()).toContain("Unsigned messages — Mac");
    expect(multiple.text()).toContain("Unsigned messages — Linux");
  });

  it.each(["loading", "error"] as const)(
    "does not offer creation for a %s key store",
    async (state) => {
      await using screen = await open({ state });
      expect(screen.text()).toContain(
        state === "loading" ? "Loading signing keys" : "Retry key storage",
      );
      expect(screen.text()).not.toContain("Create key");
    },
  );

  it("creates a key offline with explicit biometric consequences and a normalized handle", async () => {
    using _inputs = nativeInputs();
    using create = vi.spyOn(mobileSigningKeys, "createKey").mockResolvedValue(key);
    await using screen = await open({ state: { ...ready, keys: [], defaultFingerprint: null } });
    await screen.enter("GitHub username", " @maya ");
    await screen.enter("Person name", "Maya");
    await screen.press("Require biometrics");
    expect(screen.text()).toContain("every send");
    expect(screen.text()).toContain("invalidate this key");
    await screen.press("Create key");
    expect(create).toHaveBeenCalledExactlyOnceWith({
      person: "Maya",
      github: "maya",
      requireAuthentication: true,
    });
  });

  it("keeps the device default and project choice separate while offline, including Use default", async () => {
    using _menu = vi
      .spyOn(Menu, "Menu")
      .mockImplementation(({ title, actions, onPressAction, children }) => (
        <div>
          {children}
          {actions.map(({ id, title: name }) => (
            <button
              key={id}
              aria-label={`${title} · ${name}`}
              onClick={() => onPressAction?.({ nativeEvent: { event: id! } })}
            />
          ))}
        </div>
      ));
    using setDefault = vi.spyOn(mobileSigningKeys, "setDefaultKey").mockResolvedValue(undefined);
    using setProject = vi
      .spyOn(mobileSigningKeys, "setProjectKeyOverride")
      .mockResolvedValue(undefined);
    await using screen = await open({
      offlineHost: true,
      state: {
        ...ready,
        keys: [key, other],
        projectKeyOverrides: {
          [mobileSigningProjectKey(mac, projectId)]: other.fingerprint,
          [projectId]: key.fingerprint,
        },
      },
    });
    expect(screen.text().replace(/\s/g, "")).toContain(key.fingerprint);
    await screen.press("Device default · @sam");
    await screen.press("Project key · @maya");
    await screen.press("Project · Work · Linux");
    await screen.press("Project key · @sam");
    await screen.press("Project key · Use default");
    expect(setDefault).toHaveBeenCalledExactlyOnceWith(other.fingerprint);
    expect(setProject.mock.calls).toEqual([
      [{ environmentId: mac, projectId, fingerprint: key.fingerprint }],
      [{ environmentId: linux, projectId, fingerprint: other.fingerprint }],
      [{ environmentId: linux, projectId, fingerprint: null }],
    ]);
  });

  it("pins only after a fingerprint confirmation on a host with access:write", async () => {
    using confirm = vi.spyOn(Dialog, "confirm").mockResolvedValue(undefined);
    using _inspect = vi
      .spyOn(OpenPgp, "inspectMobilePublicKey")
      .mockResolvedValue({ ...key, canSign: true });
    using _state = vi.spyOn(mobileSigningKeys, "getKeysState").mockResolvedValue(ready);
    using pin = vi
      .spyOn(identityEnvironment.pinFirst, "run")
      .mockReturnValue(Effect.succeed(pinned(key)));
    await using screen = await open({ roster: EMPTY_IDENTITY_ROSTER_SNAPSHOT });
    await screen.press("Pin @maya first");
    expect(pin).not.toHaveBeenCalled();
    const dialog = confirm.mock.calls[0]![0];
    expect(dialog.message?.replace(/\s/g, "")).toContain(key.fingerprint);
    await act(async () => dialog.onConfirm());
    expect(pin.mock.calls.map(([, request]) => request)).toEqual([
      {
        environmentId: mac,
        input: {
          person: key.person,
          github: [key.github],
          publicKey: key.publicKey,
          role: "person",
        },
      },
    ]);
  });

  it("keeps the first pin and Signed only locked for a managed, read-only connection", async () => {
    using _inputs = nativeInputs();
    await using screen = await open({
      roster: EMPTY_IDENTITY_ROSTER_SNAPSHOT,
      scopes: [AuthOrchestrationReadScope],
      managed: true,
    });
    expect(screen.text()).not.toContain("Pin @maya first");
    expect(screen.text()).toContain("No permission to pin");
    expect(screen.text()).toContain("Managed by Acme.");
    expect(screen.byLabel("Signed only").hasAttribute("disabled")).toBe(true);
  });

  it("does not offer self-authorization, and discloses a permanent break before explicit recovery", async () => {
    using confirm = vi.spyOn(Dialog, "confirm").mockResolvedValue(undefined);
    using _inspect = vi
      .spyOn(OpenPgp, "inspectMobilePublicKey")
      .mockResolvedValue({ ...key, canSign: true });
    using _state = vi.spyOn(mobileSigningKeys, "getKeysState").mockResolvedValue(ready);
    using pin = vi
      .spyOn(identityEnvironment.pinFirst, "run")
      .mockReturnValue(Effect.succeed({ ...pinned(key), hasRecoveryBreak: true }));
    using append = vi.spyOn(identityEnvironment.appendRosterEntry, "run");
    await using screen = await open({ roster: pinned(other) });
    expect(screen.text()).toContain("Ask a trusted device");
    expect(screen.text()).not.toContain("Add @maya");
    expect(screen.text()).not.toContain("Add person from GitHub");
    expect(screen.text()).not.toContain("Pin @maya first");
    await screen.press("Recover lost access");
    await screen.press("Recover with @maya");
    expect(pin).not.toHaveBeenCalled();
    const dialog = confirm.mock.calls[0]![0];
    expect(dialog.message).toContain("permanent recovery break");
    await act(async () => dialog.onConfirm());
    expect(pin.mock.calls[0]?.[1].input.allowRecovery).toBe(true);
    expect(append).not.toHaveBeenCalled();
  });

  it("compares the selected GitHub fingerprint before signing and delivering a trusted endorsement", async () => {
    using _inputs = nativeInputs();
    using confirm = vi.spyOn(Dialog, "confirm").mockResolvedValue(undefined);
    using _state = vi.spyOn(mobileSigningKeys, "getKeysState").mockResolvedValue(ready);
    using _inspect = vi.spyOn(OpenPgp, "inspectMobilePublicKey").mockResolvedValue({
      ...other,
      canSign: true,
    });
    using lookup = vi.spyOn(identityEnvironment.fetchGitHubKeys, "run").mockReturnValue(
      Effect.succeed({
        username: other.github,
        keys: [{ ...other, emails: [], canSign: true }],
      }),
    );
    const entry = addSam;
    const roster = pinned(key);
    using sign = vi
      .spyOn(mobileSigningKeys, "signRosterEntry")
      .mockResolvedValue({ is: "signed", entry });
    using save = vi.spyOn(mobileSigningKeys, "addPendingProof").mockResolvedValue(undefined);
    using clear = vi.spyOn(mobileSigningKeys, "removePendingProof").mockResolvedValue(undefined);
    using append = vi.spyOn(identityEnvironment.appendRosterEntry, "run").mockReturnValue(
      Effect.succeed({
        ...roster,
        log: [...roster.log, entry],
        keys: [
          ...roster.keys,
          { ...pinned(other).keys[0]!, manuallyPinned: false, signedBy: key.fingerprint },
        ],
      }),
    );
    await using screen = await open({ roster });
    await screen.press("Add person from GitHub");
    await screen.enter("GitHub username", "@sam");
    await screen.enter("Person name", "Sam");
    await screen.press("Find GitHub keys");
    expect(lookup.mock.calls[0]?.[1]).toEqual({ environmentId: mac, input: { username: "sam" } });
    await screen.press(`Key from ${new Date(other.createdAt).toLocaleDateString()}`);
    await screen.press("Add person");
    const dialog = confirm.mock.calls[0]![0];
    expect(dialog.message?.replace(/\s/g, "")).toContain(other.fingerprint);
    expect(sign).not.toHaveBeenCalled();
    await act(async () => dialog.onConfirm());
    expect(sign).toHaveBeenCalledExactlyOnceWith({
      kind: "key-add",
      role: "person",
      createdAt: expect.any(String),
      github: ["sam"],
      person: "Sam",
      publicKey: other.publicKey,
      signingFingerprint: key.fingerprint,
    });
    expect(save).toHaveBeenCalledBefore(append);
    expect(append.mock.calls[0]?.[1]).toEqual({ environmentId: mac, input: { entry } });
    expect(clear).toHaveBeenCalledExactlyOnceWith({ entry, targetEnvironmentIds: [mac] }, mac);
  });

  it("retains an open key form, management controls and publication during key storage refresh", async () => {
    using _inputs = nativeInputs();
    using _lookup = vi
      .spyOn(identityEnvironment.checkGitHubKey, "run")
      .mockReturnValue(
        Effect.succeed({ username: key.github, fingerprint: key.fingerprint, published: true }),
      );
    await using screen = await open({ roster: pinned(key) });
    await screen.press("Check GitHub");
    await screen.press("Manage key");
    await screen.press("Create signing key");
    await screen.enter("GitHub username", "sam");
    await screen.enter("Person name", "Sam");
    for (const waiting of [true, false]) {
      await screen.refreshKeys(waiting);
      expect(screen.text()).toContain("Published");
      expect(screen.text()).toContain("Delete local key");
      expect((screen.byLabel("Person name") as HTMLInputElement).value).toBe("Sam");
    }
  });

  it("clears a previous person name when the GitHub account changes", async () => {
    using _inputs = nativeInputs();
    await using screen = await open({ roster: pinned(key) });
    await screen.press("Add person from GitHub");
    await screen.enter("GitHub username", "sam");
    await screen.enter("Person name", "Sam");
    await screen.enter("GitHub username", "lee");
    expect((screen.byLabel("Person name") as HTMLInputElement).value).toBe("");
  });

  it("suggests the existing person on GitHub lookup only while the name field is empty", async () => {
    using _inputs = nativeInputs();
    using _lookup = vi
      .spyOn(identityEnvironment.fetchGitHubKeys, "run")
      .mockReturnValue(Effect.succeed({ username: key.github, keys: [] }));
    await using screen = await open({ roster: pinned(key) });
    await screen.press("Add person from GitHub");
    await screen.enter("GitHub username", key.github);
    await screen.press("Find GitHub keys");
    expect((screen.byLabel("Person name") as HTMLInputElement).value).toBe(key.person);
    await screen.enter("Person name", "Maya Work");
    await screen.press("Find GitHub keys");
    expect((screen.byLabel("Person name") as HTMLInputElement).value).toBe("Maya Work");
  });

  it("omits empty details from the accessible picker name", async () => {
    using _menu = vi
      .spyOn(Menu, "Menu")
      .mockImplementation(({ accessibilityLabel }) => <button aria-label={accessibilityLabel} />);
    await using screen = await open({
      state: { ...ready, keys: [key, other], defaultFingerprint: "FF".repeat(20) },
    });
    expect(screen.byLabel("Device default").getAttribute("aria-label")).toBe("Device default");
  });

  it("points to rotation instead of recovery when the replacement is already trusted", async () => {
    await using screen = await open({
      roster: pinned({ ...key, fingerprint: other.fingerprint, publicKey: other.publicKey }),
      state: {
        ...ready,
        keys: [
          { ...key, replacedByFingerprint: other.fingerprint, rotationTargetEnvironmentIds: [mac] },
        ],
      },
    });
    expect(screen.text()).not.toContain("Recover lost access");
    expect(screen.text()).not.toContain("Ask a trusted device");
    expect(screen.text()).toContain("Retry rotation to use the trusted replacement");
  });

  it("reviews a pending change offline before discarding only that retry, keeping rotations protected", async () => {
    using confirm = vi.spyOn(Dialog, "confirm").mockResolvedValue(undefined);
    using _inspect = vi
      .spyOn(OpenPgp, "inspectMobilePublicKey")
      .mockResolvedValue({ ...other, canSign: true });
    const proof = { entry: addSam, targetEnvironmentIds: [mac, linux] };
    const rotation = {
      entry: revokeMaya,
      targetEnvironmentIds: [mac],
      rotationFingerprint: key.fingerprint,
    };
    using _list = vi
      .spyOn(mobileSigningKeys, "listPendingProofs")
      .mockResolvedValue([proof, rotation]);
    using remove = vi.spyOn(mobileSigningKeys, "removePendingProof").mockResolvedValue(undefined);
    await using screen = await open({ state: { ...ready, pendingProofs: [proof, rotation] } });
    expect(screen.text()).not.toContain("Review revocation for Maya");
    await screen.press("Review addition for Sam");
    const dialog = confirm.mock.calls[0]![0];
    expect(dialog.message?.replace(/\s/g, "")).toContain(other.fingerprint);
    expect(dialog.confirmText).toBe("Discard change");
    expect(remove).not.toHaveBeenCalled();
    await act(async () => dialog.onConfirm());
    expect(remove).toHaveBeenCalledExactlyOnceWith(proof, mac);
  });

  it("offers a single explicit discard for a retired key’s saved rotation on one environment", async () => {
    using confirm = vi.spyOn(Dialog, "confirm").mockResolvedValue(undefined);
    using _inspect = vi
      .spyOn(OpenPgp, "inspectMobilePublicKey")
      .mockResolvedValue({ ...other, canSign: true });
    const proofs = [addSam, revokeMaya].map((entry) => ({
      entry,
      rotationFingerprint: key.fingerprint,
      targetEnvironmentIds: [mac, linux],
    }));
    const state = {
      ...ready,
      keys: [other],
      defaultFingerprint: other.fingerprint,
      pendingProofs: proofs,
    };
    using _state = vi.spyOn(mobileSigningKeys, "getKeysState").mockResolvedValue(state);
    using _list = vi.spyOn(mobileSigningKeys, "listPendingProofs").mockResolvedValue(proofs);
    using remove = vi.spyOn(mobileSigningKeys, "removePendingProof").mockResolvedValue(undefined);
    await using screen = await open({ state });
    expect(screen.text().match(/Review saved rotation/g)).toHaveLength(1);
    await screen.press("Review saved rotation for Sam");
    const dialog = confirm.mock.calls[0]![0];
    expect(dialog.message).toContain("old secret");
    expect(dialog.message?.replace(/\s/g, "")).toContain(key.fingerprint);
    expect(dialog.message?.replace(/\s/g, "")).toContain(other.fingerprint);
    expect(remove).not.toHaveBeenCalled();
    await act(async () => dialog.onConfirm());
    expect(remove.mock.calls).toEqual([
      [proofs[1], mac],
      [proofs[0], mac],
    ]);
  });

  it("confirms the action, name and full fingerprint of each signed change before syncing", async () => {
    using confirm = vi.spyOn(Dialog, "confirm").mockResolvedValue(undefined);
    using _inspect = vi
      .spyOn(OpenPgp, "inspectMobilePublicKey")
      .mockImplementation(async (armor) => ({
        ...(armor === key.publicKey ? key : other),
        canSign: true,
      }));
    const roster = pinned(key);
    const linuxRoster = {
      ...roster,
      keys: [{ ...roster.keys[0]!, removedAt: revokeMaya.createdAt }, ...pinned(other).keys],
      log: [...roster.log, addSam, revokeMaya],
    };
    using sync = vi
      .spyOn(identityEnvironment.syncRoster, "run")
      .mockReturnValueOnce(
        Effect.succeed({
          roster: {
            ...roster,
            keys: [...roster.keys, ...pinned(other).keys],
            log: [...roster.log, addSam],
          },
          added: 1,
          rejected: 0,
        }),
      )
      .mockReturnValueOnce(Effect.succeed({ roster: linuxRoster, added: 1, rejected: 0 }));
    await using screen = await open({ roster, linuxRoster });
    await screen.press("Sync signed changes");
    const dialog = confirm.mock.calls[0]![0];
    expect(dialog.title).toContain("Mac");
    expect(dialog.message).toContain("Add Sam");
    expect(dialog.message).toContain("Revoke Maya");
    expect(dialog.message?.replace(/\s/g, "")).toContain(other.fingerprint);
    expect(dialog.message?.replace(/\s/g, "")).toContain(key.fingerprint);
    expect(sync).not.toHaveBeenCalled();
    await act(async () => dialog.onCancel?.());
    expect(sync).not.toHaveBeenCalled();
    await screen.press("Sync signed changes");
    await act(async () => confirm.mock.calls[1]![0].onConfirm());
    expect(sync.mock.calls.map(([, request]) => request.input.entries)).toEqual([
      [addSam],
      [revokeMaya],
    ]);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("explains that an unselected offline host keeps trusting the old key without blocking device-only rotation", async () => {
    using confirm = vi.spyOn(Dialog, "confirm").mockResolvedValue(undefined);
    await using screen = await open({ roster: EMPTY_IDENTITY_ROSTER_SNAPSHOT, offlineHost: true });
    await screen.press("Manage key");
    await screen.press("Rotate key");
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0]?.[0].message).toContain("Linux");
    expect(confirm.mock.calls[0]?.[0].message).toContain("trust the old key");
  });

  it("shows publication, lookup errors and environment trust independently and opens the GitHub GPG form", async () => {
    using confirm = vi.spyOn(Dialog, "confirm").mockResolvedValue(undefined);
    using openUrl = vi.spyOn(Linking, "openURL");
    using check = vi
      .spyOn(identityEnvironment.checkGitHubKey, "run")
      .mockReturnValueOnce(
        Effect.succeed({
          username: key.github,
          fingerprint: key.fingerprint,
          published: true,
        }),
      )
      .mockReturnValueOnce(Effect.die(new Error("Lookup offline")));
    await using screen = await open({ roster: pinned(other) });
    await screen.press("Add to GitHub");
    expect(confirm.mock.calls[0]?.[0].message).toContain("@maya");
    await act(async () => confirm.mock.calls[0]![0].onConfirm());
    expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://github.com/settings/gpg/new");
    await screen.press("Check GitHub");
    expect(check.mock.calls[0]?.[1]).toEqual({
      environmentId: mac,
      input: { username: key.github, fingerprint: key.fingerprint },
    });
    expect(screen.text()).toContain("Published");
    expect(screen.text()).toContain("Not trusted");
    await screen.press("Check GitHub");
    expect(screen.text()).toContain("Lookup offline");
    expect(screen.text()).not.toContain("Published");
    expect(screen.text()).not.toContain("Not published");
    expect(screen.text()).toContain("Not trusted");
  });

  it("keeps revoking a trusted key separate from irreversible local deletion", async () => {
    using confirm = vi.spyOn(Dialog, "confirm").mockResolvedValue(undefined);
    using remove = vi.spyOn(mobileSigningKeys, "deleteLocalKey").mockResolvedValue(undefined);
    using append = vi.spyOn(identityEnvironment.appendRosterEntry, "run");
    await using screen = await open({ roster: pinned(key) });
    await screen.press("Revoke a key");
    await screen.press("Maya");
    expect(confirm.mock.calls[0]?.[0].message).toContain("last trusted person key");
    expect(confirm.mock.calls[0]?.[0].message).toContain("local secret and GitHub key stay intact");
    expect(remove).not.toHaveBeenCalled();
    await screen.press("Manage key");
    await screen.press("Delete local key");
    const deletion = confirm.mock.calls[1]![0];
    expect(deletion.message).toContain("cannot recover");
    expect(deletion.message).toContain("device default");
    expect(remove).not.toHaveBeenCalled();
    await act(async () => deletion.onConfirm());
    expect(remove).toHaveBeenCalledExactlyOnceWith(key.fingerprint);
    expect(append).not.toHaveBeenCalled();
  });

  it("offers to save the signed rotation for a selected offline host and confirms both names", async () => {
    using _inputs = nativeInputs();
    using confirm = vi.spyOn(Dialog, "confirm").mockResolvedValue(undefined);
    using _alert = vi.spyOn(Dialog, "alert").mockResolvedValue(undefined);
    using _state = vi.spyOn(mobileSigningKeys, "getKeysState").mockResolvedValue(ready);
    using start = vi
      .spyOn(mobileSigningKeys, "startKeyRotation")
      .mockRejectedValue(new Error("Cancelled"));
    await using screen = await open({ roster: pinned(key), offlineHost: true });
    await screen.press("Manage key");
    await screen.press("Save rotation for Linux");
    await screen.press("Rotate key");
    expect(start).not.toHaveBeenCalled();
    const dialog = confirm.mock.calls[0]![0];
    expect(dialog.message).toContain("Mac, Linux");
    await act(async () => dialog.onConfirm());
    expect(start).toHaveBeenCalledExactlyOnceWith({
      fingerprint: key.fingerprint,
      targetEnvironmentIds: [mac, linux],
      roster: pinned(key),
    });
  });

  it("makes an interrupted rotation visible and requires confirmation to abandon it", async () => {
    using confirm = vi.spyOn(Dialog, "confirm").mockResolvedValue(undefined);
    using abandon = vi.spyOn(mobileSigningKeys, "abandonKeyRotation").mockResolvedValue(undefined);
    const state = {
      ...ready,
      keys: [
        { ...key, replacedByFingerprint: other.fingerprint, rotationTargetEnvironmentIds: [mac] },
      ],
    };
    using _state = vi.spyOn(mobileSigningKeys, "getKeysState").mockResolvedValue(state);
    await using screen = await open({ state, roster: pinned(key) });
    expect(screen.text()).toContain("Retry rotation");
    expect(screen.text()).not.toContain("Delete local key");
    await screen.press("Abandon rotation");
    expect(abandon).not.toHaveBeenCalled();
    await act(async () => confirm.mock.calls[0]![0].onConfirm());
    expect(abandon).toHaveBeenCalledExactlyOnceWith(key.fingerprint);
  });
});
