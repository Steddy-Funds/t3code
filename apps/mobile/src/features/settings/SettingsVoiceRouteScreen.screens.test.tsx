import { RegistryContext } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import Constants from "expo-constants";
import { File } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Platform } from "react-native";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { mobilePreferencesAtom } from "../../state/preferences";
import * as installFireShortcutModule from "../fire-and-forget/installFireShortcut";
import { localVoiceTranscriberAtom } from "../voice-input/VoiceInputProvider";
import { voiceGrantAtom } from "../voice-input/voiceDestination";
import { AppearancePreferencesProvider } from "./appearance/AppearancePreferencesProvider";
import { SettingsVoiceRouteScreen } from "./SettingsVoiceRouteScreen";

const SHORTCUT_BUTTON_LABEL = "Add Fire & Forget Shortcut";

afterEach(() => {
  vi.restoreAllMocks();
});

async function openVoiceSettings(options?: {
  readonly platform?: "ios" | "android";
  readonly expoConfig?: {
    readonly extra?: Record<string, unknown>;
    readonly updates?: { readonly url?: string };
  };
}) {
  await using cleanup = new AsyncDisposableStack();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  cleanup.defer(() => {
    vi.unstubAllGlobals();
  });

  const mutablePlatform = Platform as { OS: string };
  const previousOs = mutablePlatform.OS;
  mutablePlatform.OS = options?.platform ?? "ios";
  cleanup.defer(() => {
    mutablePlatform.OS = previousOs;
  });

  const mutableConstants = Constants as {
    expoConfig?: {
      readonly version?: string;
      readonly extra?: Record<string, unknown>;
      readonly updates?: { readonly url?: string };
    };
  };
  const previousExpoConfig = mutableConstants.expoConfig;
  mutableConstants.expoConfig = { version: "0.0.0", ...options?.expoConfig };
  cleanup.defer(() => {
    mutableConstants.expoConfig = previousExpoConfig;
  });

  const registry = AtomRegistry.make();
  cleanup.defer(() => {
    registry.dispose();
  });
  const holds = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
  };
  holds(connectionAtomRuntime.layer, Layer.effectDiscard(Effect.never) as never);
  holds(mobilePreferencesAtom, AsyncResult.success({}));
  holds(environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() });
  holds(localVoiceTranscriberAtom, null);
  holds(voiceGrantAtom, null);

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  cleanup.defer(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
    }
  });

  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <AppearancePreferencesProvider>
          <SettingsVoiceRouteScreen />
        </AppearancePreferencesProvider>
      </RegistryContext>,
    ),
  );

  const owned = cleanup.move();
  const findButton = (label: string) =>
    [...container.querySelectorAll<HTMLElement>("[aria-label]")].find(
      (element) => element.getAttribute("aria-label") === label,
    );
  return {
    text: () => container.textContent ?? "",
    findButton,
    press: async (label: string) => {
      const button = findButton(label);
      if (!button) throw new Error(`Missing button "${label}"`);
      await act(async () => {
        button.click();
      });
    },
    async [Symbol.asyncDispose]() {
      await owned.disposeAsync();
    },
  };
}

describe("SettingsVoiceRouteScreen Fire & Forget shortcut", () => {
  it("renders on iOS when a shortcut URL resolves and guards against double-taps while installing", async () => {
    const deferred = Promise.withResolvers<void>();
    const installSpy = vi
      .spyOn(installFireShortcutModule, "installFireShortcut")
      .mockReturnValue(deferred.promise);

    await using screen = await openVoiceSettings({
      platform: "ios",
      expoConfig: {
        updates: { url: "https://steddy-compute.tail43a582.ts.net:8444/ota/manifest" },
      },
    });

    expect(screen.findButton(SHORTCUT_BUTTON_LABEL)).toBeDefined();

    await screen.press(SHORTCUT_BUTTON_LABEL);
    expect(installSpy).toHaveBeenCalledExactlyOnceWith(
      "https://steddy-compute.tail43a582.ts.net:8444/shortcuts/akivabot-fire-and-forget.shortcut",
      { dialogTitle: SHORTCUT_BUTTON_LABEL },
    );
    expect(screen.findButton(SHORTCUT_BUTTON_LABEL)?.getAttribute("aria-disabled")).toBe("true");
    expect(screen.findButton(SHORTCUT_BUTTON_LABEL)?.getAttribute("aria-busy")).toBe("true");

    await screen.press(SHORTCUT_BUTTON_LABEL);
    expect(installSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferred.resolve();
      await deferred.promise;
    });
    expect(screen.findButton(SHORTCUT_BUTTON_LABEL)?.getAttribute("aria-disabled")).not.toBe(
      "true",
    );
  });

  it("coalesces an in-flight download across screen unmount and remount", async () => {
    const deferredDownload = Promise.withResolvers<InstanceType<typeof File>>();
    const downloadSpy = vi
      .spyOn(File, "downloadFileAsync")
      .mockImplementation(async (_url, destination) => {
        const file = destination as InstanceType<typeof File>;
        const result = await deferredDownload.promise;
        file.create();
        return result;
      });
    const shareSpy = vi.spyOn(Sharing, "shareAsync").mockResolvedValue(undefined);
    const expoConfig = {
      updates: { url: "https://steddy-compute.tail43a582.ts.net:8444/ota/manifest" },
    };

    {
      await using firstMount = await openVoiceSettings({ platform: "ios", expoConfig });
      await firstMount.press(SHORTCUT_BUTTON_LABEL);
      expect(downloadSpy).toHaveBeenCalledTimes(1);
    }

    await using secondMount = await openVoiceSettings({ platform: "ios", expoConfig });
    expect(secondMount.findButton(SHORTCUT_BUTTON_LABEL)?.getAttribute("aria-disabled")).toBe(
      "true",
    );
    expect(secondMount.findButton(SHORTCUT_BUTTON_LABEL)?.getAttribute("aria-busy")).toBe("true");

    await secondMount.press(SHORTCUT_BUTTON_LABEL);
    expect(downloadSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferredDownload.resolve(new File("file:///sandbox/Cache/akivabot-fire-and-forget.shortcut"));
      await deferredDownload.promise;
    });

    expect(downloadSpy).toHaveBeenCalledTimes(1);
    expect(shareSpy).toHaveBeenCalledTimes(1);
    expect(secondMount.findButton(SHORTCUT_BUTTON_LABEL)?.getAttribute("aria-disabled")).not.toBe(
      "true",
    );
  });

  it("alerts with a clean error message when shortcut installation fails", async () => {
    const alertSpy = vi.spyOn(Dialog, "alert").mockImplementation(() => undefined);
    const installSpy = vi
      .spyOn(installFireShortcutModule, "installFireShortcut")
      .mockRejectedValueOnce(new Error("Server unreachable"))
      .mockRejectedValueOnce({});

    await using screen = await openVoiceSettings({
      platform: "ios",
      expoConfig: {
        extra: { fireShortcutUrl: "https://www.icloud.com/shortcuts/abc123" },
      },
    });

    await screen.press(SHORTCUT_BUTTON_LABEL);
    expect(alertSpy).toHaveBeenCalledWith("Could not add shortcut", "Server unreachable");

    await screen.press(SHORTCUT_BUTTON_LABEL);
    expect(alertSpy).toHaveBeenCalledWith(
      "Could not add shortcut",
      "Make sure you’re connected to your server and try again.",
    );
    expect(installSpy).toHaveBeenCalledTimes(2);
  });

  it("hides the shortcut row when no URL resolves or on Android", async () => {
    {
      await using screen = await openVoiceSettings({
        platform: "ios",
        expoConfig: {
          updates: { url: "https://u.expo.dev/d763fcb8-d37c-41ea-a773-b54a0ab4a454" },
        },
      });
      expect(screen.findButton(SHORTCUT_BUTTON_LABEL)).toBeUndefined();
    }

    {
      await using screen = await openVoiceSettings({
        platform: "android",
        expoConfig: {
          extra: { fireShortcutUrl: "https://www.icloud.com/shortcuts/abc123" },
        },
      });
      expect(screen.findButton(SHORTCUT_BUTTON_LABEL)).toBeUndefined();
    }
  });
});
