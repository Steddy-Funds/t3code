// oxlint-disable effecttsgo/node-builtin-import -- reads the static web app manifest and verifies its icon files exist.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { MailPushSubscription, MailPushUnsubscribeInput } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  base64UrlToBytes,
  bytesToBase64Url,
  getMailPushAvailability,
  subscribeMailPush,
  syncExistingMailPushSubscription,
  syncMailAppBadge,
  unsubscribeMailPush,
  type MailPushBrowserSubscription,
  type MailPushEnvironment,
  type MailPushManagerLike,
} from "./mailboxPush";

const SAMPLE_VAPID_KEY = bytesToBase64Url(new Uint8Array(65).fill(4).buffer);
const OTHER_VAPID_KEY = bytesToBase64Url(new Uint8Array(65).fill(7).buffer);
const SAMPLE_P256DH = new Uint8Array(65).fill(9).buffer;
const SAMPLE_AUTH = new Uint8Array(16).fill(3).buffer;

function makeSubscription(overrides?: {
  readonly endpoint?: string;
  readonly applicationServerKey?: ArrayBuffer | null;
  readonly unsubscribe?: () => Promise<boolean>;
}): MailPushBrowserSubscription {
  return {
    endpoint: overrides?.endpoint ?? "https://web.push.apple.com/QTestSubscription",
    options: {
      applicationServerKey:
        overrides?.applicationServerKey === undefined
          ? base64UrlToBytes(SAMPLE_VAPID_KEY).buffer
          : overrides.applicationServerKey,
    },
    getKey: (name) => (name === "p256dh" ? SAMPLE_P256DH : SAMPLE_AUTH),
    unsubscribe: overrides?.unsubscribe ?? vi.fn(async () => true),
  };
}

function makeEnv(overrides?: Partial<MailPushEnvironment>): MailPushEnvironment {
  const pushManager: MailPushManagerLike = {
    getSubscription: vi.fn(async () => null),
    subscribe: vi.fn(async () => makeSubscription()),
  };
  return {
    isSecureContext: true,
    protocol: "https:",
    origin: "https://steddy-compute.tail.ts.net",
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
    maxTouchPoints: 5,
    standalone: true,
    isDesktopApp: false,
    pushManager,
    notificationPermission: "default",
    requestNotificationPermission: vi.fn(async () => "granted" as const),
    ...overrides,
  };
}

describe("getMailPushAvailability", () => {
  it("reports no_https when opened over plain HTTP, even on iPhone", () => {
    expect(
      getMailPushAvailability(
        makeEnv({
          isSecureContext: false,
          protocol: "http:",
          origin: "http://100.64.0.2:3780",
          standalone: false,
          pushManager: null,
          notificationPermission: null,
        }),
      ),
    ).toEqual({ available: false, reason: "no_https" });
  });

  it("reports not_home_screen on iPhone and iPad browser tabs before Home Screen install", () => {
    expect(
      getMailPushAvailability(
        makeEnv({
          standalone: false,
          pushManager: null,
          notificationPermission: null,
        }),
      ),
    ).toEqual({ available: false, reason: "not_home_screen" });

    expect(
      getMailPushAvailability(
        makeEnv({
          userAgent:
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15",
          platform: "MacIntel",
          maxTouchPoints: 5,
          standalone: false,
          pushManager: null,
          notificationPermission: null,
        }),
      ),
    ).toEqual({ available: false, reason: "not_home_screen" });
  });

  it("reports unsupported when declarative window.pushManager is absent or inside desktop app", () => {
    expect(getMailPushAvailability(makeEnv({ pushManager: null }))).toEqual({
      available: false,
      reason: "unsupported",
    });
    expect(getMailPushAvailability(makeEnv({ isDesktopApp: true }))).toEqual({
      available: false,
      reason: "unsupported",
    });
  });

  it("reports permission_denied when notifications were refused", () => {
    expect(getMailPushAvailability(makeEnv({ notificationPermission: "denied" }))).toEqual({
      available: false,
      reason: "permission_denied",
    });
  });

  it("reports available on HTTPS iOS Home Screen with window.pushManager", () => {
    expect(getMailPushAvailability(makeEnv())).toEqual({ available: true });
    expect(getMailPushAvailability(makeEnv({ notificationPermission: "granted" }))).toEqual({
      available: true,
    });
  });
});

describe("subscribeMailPush and unsubscribeMailPush", () => {
  it("requests permission before fetching the VAPID key and registers endpoint, origin, and keys", async () => {
    const order: string[] = [];
    const register = vi.fn(async (_subscription: MailPushSubscription) => {
      order.push("register");
    });
    const getPublicKey = vi.fn(async () => {
      order.push("getPublicKey");
      return SAMPLE_VAPID_KEY;
    });
    const subscribe = vi.fn(async () => {
      order.push("pushManager.subscribe");
      return makeSubscription();
    });
    const env = makeEnv({
      requestNotificationPermission: vi.fn(async () => {
        order.push("requestPermission");
        return "granted" as const;
      }),
      pushManager: {
        getSubscription: vi.fn(async () => null),
        subscribe,
      },
    });

    const outcome = await subscribeMailPush({ getPublicKey, register, env });
    expect(outcome).toEqual({
      status: "subscribed",
      endpoint: "https://web.push.apple.com/QTestSubscription",
    });
    expect(order).toEqual([
      "requestPermission",
      "getPublicKey",
      "pushManager.subscribe",
      "register",
    ]);
    expect(register).toHaveBeenCalledTimes(1);
    const registered = register.mock.calls[0]![0];
    expect(registered.endpoint).toBe("https://web.push.apple.com/QTestSubscription");
    expect(registered.origin).toBe("https://steddy-compute.tail.ts.net");
    expect(registered.keys.p256dh).toBe(bytesToBase64Url(SAMPLE_P256DH));
    expect(Redacted.value(registered.keys.auth)).toBe(bytesToBase64Url(SAMPLE_AUTH));
    expect(registered.label).toBe("iPhone");
  });

  it("replaces an existing subscription when the server VAPID key changed", async () => {
    const oldUnsubscribe = vi.fn(async () => true);
    const oldSub = makeSubscription({
      endpoint: "https://web.push.apple.com/QOld",
      applicationServerKey: base64UrlToBytes(OTHER_VAPID_KEY).buffer,
      unsubscribe: oldUnsubscribe,
    });
    const freshSub = makeSubscription({ endpoint: "https://web.push.apple.com/QNew" });
    const register = vi.fn<(subscription: MailPushSubscription) => Promise<void>>(
      async () => undefined,
    );
    const env = makeEnv({
      notificationPermission: "granted",
      pushManager: {
        getSubscription: vi.fn(async () => oldSub),
        subscribe: vi.fn(async () => freshSub),
      },
    });

    const outcome = await subscribeMailPush({
      getPublicKey: async () => SAMPLE_VAPID_KEY,
      register,
      env,
    });
    expect(oldUnsubscribe).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({
      status: "subscribed",
      endpoint: "https://web.push.apple.com/QNew",
    });
  });

  it("unsubscribes the new browser subscription if registering with the server fails", async () => {
    const cleanupUnsubscribe = vi.fn(async () => true);
    const createdSub = makeSubscription({ unsubscribe: cleanupUnsubscribe });
    const env = makeEnv({
      notificationPermission: "granted",
      pushManager: {
        getSubscription: vi.fn(async () => null),
        subscribe: vi.fn(async () => createdSub),
      },
    });

    await expect(
      subscribeMailPush({
        getPublicKey: async () => SAMPLE_VAPID_KEY,
        register: async () => {
          throw new Error("server refused");
        },
        env,
      }),
    ).rejects.toThrow("server refused");
    expect(cleanupUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it("returns permission_denied when the user refuses the permission prompt", async () => {
    const getPublicKey = vi.fn(async () => SAMPLE_VAPID_KEY);
    const env = makeEnv({
      requestNotificationPermission: vi.fn(async () => "denied" as const),
    });

    const outcome = await subscribeMailPush({
      getPublicKey,
      register: vi.fn<(subscription: MailPushSubscription) => Promise<void>>(async () => undefined),
      env,
    });
    expect(outcome).toEqual({ status: "unavailable", reason: "permission_denied" });
    expect(getPublicKey).not.toHaveBeenCalled();
  });

  it("unregisters on the server before unsubscribing in the browser", async () => {
    const order: string[] = [];
    const browserUnsubscribe = vi.fn(async () => {
      order.push("browser.unsubscribe");
      return true;
    });
    const existing = makeSubscription({ unsubscribe: browserUnsubscribe });
    const unregister = vi.fn(async (_input: MailPushUnsubscribeInput) => {
      order.push("server.unsubscribe");
    });
    const env = makeEnv({
      pushManager: {
        getSubscription: vi.fn(async () => existing),
        subscribe: vi.fn(async () => existing),
      },
    });

    expect(await unsubscribeMailPush({ unregister, env })).toEqual({ unsubscribed: true });
    expect(order).toEqual(["server.unsubscribe", "browser.unsubscribe"]);
    expect(unregister).toHaveBeenCalledWith({
      endpoint: "https://web.push.apple.com/QTestSubscription",
    });
  });
});

describe("syncExistingMailPushSubscription", () => {
  it("re-registers when the existing browser subscription matches the server VAPID key", async () => {
    const existing = makeSubscription();
    const register = vi.fn<(subscription: MailPushSubscription) => Promise<void>>(
      async () => undefined,
    );
    const env = makeEnv({
      notificationPermission: "granted",
      pushManager: {
        getSubscription: vi.fn(async () => existing),
        subscribe: vi.fn(async () => existing),
      },
    });

    const outcome = await syncExistingMailPushSubscription({
      getPublicKey: async () => SAMPLE_VAPID_KEY,
      register,
      env,
    });
    expect(outcome).toEqual({
      status: "synced",
      endpoint: "https://web.push.apple.com/QTestSubscription",
      publicKey: SAMPLE_VAPID_KEY,
    });
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0]?.[0].origin).toBe("https://steddy-compute.tail.ts.net");
  });

  it("reports mismatch and skips registration when the browser key differs or is absent", async () => {
    for (const applicationServerKey of [base64UrlToBytes(OTHER_VAPID_KEY).buffer, null]) {
      const existing = makeSubscription({ applicationServerKey });
      const register = vi.fn<(subscription: MailPushSubscription) => Promise<void>>(
        async () => undefined,
      );
      const env = makeEnv({
        notificationPermission: "granted",
        pushManager: {
          getSubscription: vi.fn(async () => existing),
          subscribe: vi.fn(async () => existing),
        },
      });

      const outcome = await syncExistingMailPushSubscription({
        getPublicKey: async () => SAMPLE_VAPID_KEY,
        register,
        env,
      });
      expect(outcome).toEqual({ status: "mismatch", publicKey: SAMPLE_VAPID_KEY });
      expect(register).not.toHaveBeenCalled();
    }
  });

  it("skips server calls when there is no browser subscription or push is unavailable", async () => {
    const getPublicKey = vi.fn(async () => SAMPLE_VAPID_KEY);
    const register = vi.fn<(subscription: MailPushSubscription) => Promise<void>>(
      async () => undefined,
    );

    expect(
      await syncExistingMailPushSubscription({
        getPublicKey,
        register,
        env: makeEnv(),
      }),
    ).toEqual({ status: "none" });
    expect(
      await syncExistingMailPushSubscription({
        getPublicKey,
        register,
        env: makeEnv({ isDesktopApp: true }),
      }),
    ).toEqual({ status: "unavailable", reason: "unsupported" });
    expect(getPublicKey).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });
});

describe("syncMailAppBadge", () => {
  it("sets the app badge to the open count and clears it at zero", async () => {
    const setAppBadge = vi.fn<(count?: number) => Promise<void>>(async () => undefined);
    const clearAppBadge = vi.fn(async () => undefined);
    const badgeNav = { setAppBadge, clearAppBadge };

    await syncMailAppBadge(3, { navigator: badgeNav, isDesktopApp: false });
    await syncMailAppBadge(1, { navigator: badgeNav, isDesktopApp: false });
    await syncMailAppBadge(0, { navigator: badgeNav, isDesktopApp: false });

    expect(setAppBadge.mock.calls).toEqual([[3], [1]]);
    expect(clearAppBadge).toHaveBeenCalledTimes(1);
  });

  it("no-ops inside the desktop app or when the badging API is missing", () => {
    const setAppBadge = vi.fn<(count?: number) => Promise<void>>(async () => undefined);
    const clearAppBadge = vi.fn(async () => undefined);

    expect(
      syncMailAppBadge(2, { navigator: { setAppBadge, clearAppBadge }, isDesktopApp: true }),
    ).toBeNull();
    expect(syncMailAppBadge(2, { navigator: {}, isDesktopApp: false })).toBeNull();
    expect(setAppBadge).not.toHaveBeenCalled();
    expect(clearAppBadge).not.toHaveBeenCalled();
  });

  it("swallows rejected badging calls cleanly", async () => {
    const setAppBadge = vi.fn<(count?: number) => Promise<void>>(async () => {
      throw new Error("not installed");
    });
    const clearAppBadge = vi.fn(async () => {
      throw new Error("not installed");
    });

    await expect(
      syncMailAppBadge(2, { navigator: { setAppBadge, clearAppBadge }, isDesktopApp: false }),
    ).resolves.toBeUndefined();
    await expect(
      syncMailAppBadge(0, { navigator: { setAppBadge, clearAppBadge }, isDesktopApp: false }),
    ).resolves.toBeUndefined();
  });
});

describe("web app manifest for Home Screen push", () => {
  it("declares standalone display, root scope covering /mailbox, and existing PNG icons", () => {
    const publicDir = NodePath.resolve(import.meta.dirname, "../public");
    const manifest = JSON.parse(
      NodeFS.readFileSync(NodePath.join(publicDir, "manifest.webmanifest"), "utf8"),
    ) as {
      readonly name: string;
      readonly short_name: string;
      readonly start_url: string;
      readonly scope: string;
      readonly display: string;
      readonly icons: ReadonlyArray<{
        readonly src: string;
        readonly sizes: string;
        readonly type: string;
      }>;
    };

    expect(manifest.display).toBe("standalone");
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.name).toBe("T3 Code");
    expect(manifest.short_name).toBe("T3 Code");
    expect(manifest.icons.some((icon) => icon.sizes === "180x180")).toBe(true);
    expect(manifest.icons.some((icon) => icon.sizes === "192x192")).toBe(true);
    for (const icon of manifest.icons) {
      expect(NodeFS.existsSync(NodePath.join(publicDir, icon.src.replace(/^\//, "")))).toBe(true);
    }
  });
});
