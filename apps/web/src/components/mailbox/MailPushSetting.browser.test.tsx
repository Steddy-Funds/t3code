import type { MailPushSubscription, MailPushUnsubscribeInput } from "@t3tools/contracts";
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
import { MailPushSettingControl } from "./MailPushSetting";

const SAMPLE_VAPID_KEY = bytesToBase64Url(new Uint8Array(65).fill(4).buffer);
const SAMPLE_P256DH = new Uint8Array(65).fill(9).buffer;
const SAMPLE_AUTH = new Uint8Array(16).fill(3).buffer;

function makeEnv(overrides?: Partial<MailPushEnvironment>): {
  readonly env: MailPushEnvironment;
  readonly getActiveSubscription: () => MailPushBrowserSubscription | null;
} {
  let activeSubscription: MailPushBrowserSubscription | null = null;
  const makeBrowserSubscription = (): MailPushBrowserSubscription => ({
    endpoint: "https://web.push.apple.com/QBrowserTest1",
    options: { applicationServerKey: base64UrlToBytes(SAMPLE_VAPID_KEY).buffer },
    getKey: (name) => (name === "p256dh" ? SAMPLE_P256DH : SAMPLE_AUTH),
    unsubscribe: async () => {
      activeSubscription = null;
      return true;
    },
  });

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
        activeSubscription = makeBrowserSubscription();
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
});
