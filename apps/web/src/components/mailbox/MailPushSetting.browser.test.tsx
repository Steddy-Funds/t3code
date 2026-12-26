import {
  EnvironmentId,
  type MailPushSubscription,
  type MailPushUnsubscribeInput,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  type MailPushBrowserSubscription,
  type MailPushEnvironment,
} from "../../mailboxPush";
import { startMailboxPushSync } from "../../mailboxPushSync";
import type { MailboxState } from "../../state/mailbox";
import { MailPushSettingControl } from "./MailPushSetting";

const SAMPLE_VAPID_KEY = bytesToBase64Url(new Uint8Array(65).fill(4).buffer);
const OTHER_VAPID_KEY = bytesToBase64Url(new Uint8Array(65).fill(7).buffer);
const SAMPLE_P256DH = new Uint8Array(65).fill(9).buffer;
const SAMPLE_AUTH = new Uint8Array(16).fill(3).buffer;

function makeBrowserSubscription(
  applicationServerKey: ArrayBuffer | null = base64UrlToBytes(SAMPLE_VAPID_KEY).buffer,
  onUnsubscribe?: () => void,
): MailPushBrowserSubscription {
  return {
    endpoint: "https://web.push.apple.com/QBrowserTest1",
    options: { applicationServerKey },
    getKey: (name) => (name === "p256dh" ? SAMPLE_P256DH : SAMPLE_AUTH),
    unsubscribe: async () => {
      onUnsubscribe?.();
      return true;
    },
  };
}

function makeEnv(
  overrides?: Partial<MailPushEnvironment>,
  initialSubscription: MailPushBrowserSubscription | null = null,
): {
  readonly env: MailPushEnvironment;
  readonly getActiveSubscription: () => MailPushBrowserSubscription | null;
} {
  let activeSubscription: MailPushBrowserSubscription | null = initialSubscription;
  const env: MailPushEnvironment = {
    isSecureContext: true,
    protocol: "https:",
    origin: "https://steddy-compute.tail.ts.net",
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
    maxTouchPoints: 5,
    standalone: true,
    isDesktopApp: false,
    pushManager: {
      getSubscription: async () => activeSubscription,
      subscribe: async () => {
        activeSubscription = makeBrowserSubscription(
          base64UrlToBytes(SAMPLE_VAPID_KEY).buffer,
          () => {
            activeSubscription = null;
          },
        );
        return activeSubscription;
      },
    },
    notificationPermission: "default",
    requestNotificationPermission: async () => "granted",
    ...overrides,
  };
  return { env, getActiveSubscription: () => activeSubscription };
}

describe("MailPushSetting", () => {
  it.each([
    [
      "no_https",
      { isSecureContext: false, protocol: "http:", origin: "http://100.64.0.2:3780" },
      "Open T3 Code over HTTPS to turn on notifications.",
    ],
    [
      "not_home_screen",
      { standalone: false, pushManager: null, notificationPermission: null },
      "Add T3 Code to your Home Screen, then open it from there.",
    ],
    [
      "permission_denied",
      { notificationPermission: "denied" as const },
      "Notifications are blocked. Allow them in your browser or system settings.",
    ],
    ["unsupported", { pushManager: null }, "This browser doesn't support push notifications."],
  ] as const)("keeps the switch disabled and explains %s", async (_reason, envOverrides, text) => {
    const { env } = makeEnv(envOverrides);
    await using screen = await render(
      <MailPushSettingControl
        canOperate
        hasEnvironment
        cacheKey="env-1"
        getPublicKey={async () => SAMPLE_VAPID_KEY}
        register={async () => undefined}
        unregister={async () => undefined}
        env={env}
      />,
    );

    await expect.element(screen.getByRole("switch", { name: "Notify me" })).toBeDisabled();
    await expect.element(screen.getByText(text)).toBeVisible();
  });

  it("shows no extra text when available and toggles subscribe and unsubscribe", async () => {
    const { env, getActiveSubscription } = makeEnv();
    const getPublicKey = vi.fn(async () => SAMPLE_VAPID_KEY);
    const register = vi.fn(async (_subscription: MailPushSubscription) => undefined);
    const unregister = vi.fn(async (_input: MailPushUnsubscribeInput) => undefined);

    await using screen = await render(
      <MailPushSettingControl
        canOperate
        hasEnvironment
        cacheKey="env-1"
        getPublicKey={getPublicKey}
        register={register}
        unregister={unregister}
        env={env}
      />,
    );
    const toggle = screen.getByRole("switch", { name: "Notify me" });

    await expect.element(toggle).toBeEnabled();
    await expect.element(toggle).not.toBeChecked();
    expect(screen.container.textContent?.trim()).toBe("Notify me");

    await userEvent.click(toggle);
    await expect.element(toggle).toBeChecked();
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0]?.[0].origin).toBe("https://steddy-compute.tail.ts.net");
    expect(getActiveSubscription()?.endpoint).toBe("https://web.push.apple.com/QBrowserTest1");

    await userEvent.click(toggle);
    await expect.element(toggle).not.toBeChecked();
    expect(unregister).toHaveBeenCalledWith({
      endpoint: "https://web.push.apple.com/QBrowserTest1",
    });
    expect(getActiveSubscription()).toBeNull();
  });

  it("disables the switch when the connection lacks operate permission", async () => {
    const { env } = makeEnv();
    await using screen = await render(
      <MailPushSettingControl
        canOperate={false}
        hasEnvironment
        cacheKey="env-1"
        getPublicKey={async () => SAMPLE_VAPID_KEY}
        register={async () => undefined}
        unregister={async () => undefined}
        env={env}
      />,
    );

    await expect.element(screen.getByRole("switch", { name: "Notify me" })).toBeDisabled();
    await expect
      .element(screen.getByText("This connection can't change notifications on this machine."))
      .toBeVisible();
  });

  it("shows an alert and keeps the switch off when server registration fails", async () => {
    const { env, getActiveSubscription } = makeEnv();
    await using screen = await render(
      <MailPushSettingControl
        canOperate
        hasEnvironment
        cacheKey="env-1"
        getPublicKey={async () => SAMPLE_VAPID_KEY}
        register={async () => {
          throw new Error("Push endpoint refused");
        }}
        unregister={async () => undefined}
        env={env}
      />,
    );
    const toggle = screen.getByRole("switch", { name: "Notify me" });
    await expect.element(toggle).toBeEnabled();

    await userEvent.click(toggle);
    await expect.element(toggle).not.toBeChecked();
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Push endpoint refused");
    expect(getActiveSubscription()).toBeNull();
  });

  it("shows off without registering when the browser subscription belongs to another mailbox key", async () => {
    const existing = makeBrowserSubscription(base64UrlToBytes(OTHER_VAPID_KEY).buffer);
    const { env } = makeEnv({ notificationPermission: "granted" }, existing);
    const register = vi.fn(async () => undefined);

    await using screen = await render(
      <MailPushSettingControl
        canOperate
        hasEnvironment
        cacheKey="env-other"
        getPublicKey={async () => SAMPLE_VAPID_KEY}
        register={register}
        unregister={async () => undefined}
        env={env}
      />,
    );

    const toggle = screen.getByRole("switch", { name: "Notify me" });
    await expect.element(toggle).toBeEnabled();
    await expect.element(toggle).not.toBeChecked();
    expect(register).not.toHaveBeenCalled();
  });

  it("re-registers a matching browser subscription on mount and shows on only after register succeeds", async () => {
    const existing = makeBrowserSubscription(base64UrlToBytes(SAMPLE_VAPID_KEY).buffer);
    const { env } = makeEnv({ notificationPermission: "granted" }, existing);
    let resolveRegister!: () => void;
    const register = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRegister = resolve;
        }),
    );

    await using screen = await render(
      <MailPushSettingControl
        canOperate
        hasEnvironment
        cacheKey="env-match"
        getPublicKey={async () => SAMPLE_VAPID_KEY}
        register={register}
        unregister={async () => undefined}
        env={env}
      />,
    );

    const toggle = screen.getByRole("switch", { name: "Notify me" });
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1));
    await expect.element(toggle).not.toBeChecked();

    resolveRegister();
    await expect.element(toggle).toBeEnabled();
    await expect.element(toggle).toBeChecked();
  });

  it("stays off on mount when re-registering a matching browser subscription fails", async () => {
    const existing = makeBrowserSubscription(base64UrlToBytes(SAMPLE_VAPID_KEY).buffer);
    const { env } = makeEnv({ notificationPermission: "granted" }, existing);
    const register = vi.fn(async () => {
      throw new Error("server unavailable");
    });

    await using screen = await render(
      <MailPushSettingControl
        canOperate
        hasEnvironment
        cacheKey="env-fail"
        getPublicKey={async () => SAMPLE_VAPID_KEY}
        register={register}
        unregister={async () => undefined}
        env={env}
      />,
    );

    const toggle = screen.getByRole("switch", { name: "Notify me" });
    await expect.element(toggle).toBeEnabled();
    await expect.element(toggle).not.toBeChecked();
    expect(register).toHaveBeenCalledTimes(1);
  });
});

describe("startMailboxPushSync", () => {
  it("updates the app badge with open counts and re-registers on app open and session replacement", async () => {
    const envId = EnvironmentId.make("env-mailbox");
    const registry = AtomRegistry.make();
    const readyState = (open: number): MailboxState => ({
      state: "ready",
      environmentId: envId,
      name: "Studio",
      away: null,
      view: {
        now: "2026-12-26T00:00:00.000Z",
        mails: [],
        counts: { open, incoming: 0 },
        closedRevision: 0,
        stuck: [],
        icons: {},
      },
    });
    const stateAtom = Atom.make<MailboxState>({ state: "loading" });
    const envIdAtom = Atom.make<EnvironmentId | null>(envId);
    const phaseAtom = Atom.make<string | null>("connected");
    const sessionAtom = Atom.make<{ readonly sessionId: string | null; readonly canSync: boolean }>(
      {
        sessionId: "sess-1",
        canSync: true,
      },
    );
    const setAppBadge = vi.fn(async () => undefined);
    const clearAppBadge = vi.fn(async () => undefined);
    const register = vi.fn(async () => undefined);
    const existing = makeBrowserSubscription(base64UrlToBytes(SAMPLE_VAPID_KEY).buffer);
    const { env } = makeEnv({ notificationPermission: "granted" }, existing);

    const stop = startMailboxPushSync(registry, {
      mailboxStateAtom: stateAtom,
      mailboxEnvironmentIdAtom: envIdAtom,
      connectionPhaseAtom: () => phaseAtom,
      sessionAtom: () => sessionAtom,
      getEnvironment: () => env,
      badge: { navigator: { setAppBadge, clearAppBadge }, isDesktopApp: false },
      getPublicKey: async () => SAMPLE_VAPID_KEY,
      register,
    });

    try {
      await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1));
      expect(setAppBadge).not.toHaveBeenCalled();

      registry.set(stateAtom, readyState(2));
      expect(setAppBadge).toHaveBeenCalledWith(2);

      registry.set(stateAtom, readyState(1));
      expect(setAppBadge).toHaveBeenCalledWith(1);

      registry.set(stateAtom, readyState(0));
      expect(clearAppBadge).toHaveBeenCalledTimes(1);

      registry.set(sessionAtom, { sessionId: "sess-2", canSync: true });
      await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
    } finally {
      stop();
    }
  });
});
