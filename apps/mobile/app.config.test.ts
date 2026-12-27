import * as NodeModule from "node:module";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    ...(process.env.APP_VARIANT !== undefined ? { APP_VARIANT: process.env.APP_VARIANT } : {}),
    ...(process.env.T3CODE_MOBILE_UPDATES_URL !== undefined
      ? { T3CODE_MOBILE_UPDATES_URL: process.env.T3CODE_MOBILE_UPDATES_URL }
      : {}),
    ...(process.env.T3CODE_MOBILE_FIRE_SHORTCUT_URL !== undefined
      ? { T3CODE_MOBILE_FIRE_SHORTCUT_URL: process.env.T3CODE_MOBILE_FIRE_SHORTCUT_URL }
      : {}),
    ...(process.env.T3CODE_IOS_PERSONAL_TEAM !== undefined
      ? { T3CODE_IOS_PERSONAL_TEAM: process.env.T3CODE_IOS_PERSONAL_TEAM }
      : {}),
    ...(process.env.T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID !== undefined
      ? {
          T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: process.env.T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID,
        }
      : {}),
    ...(process.env.T3CODE_IOS_APS_ENVIRONMENT !== undefined
      ? { T3CODE_IOS_APS_ENVIRONMENT: process.env.T3CODE_IOS_APS_ENVIRONMENT }
      : {}),
    ...(process.env.T3CODE_IOS_WIDGETS !== undefined
      ? { T3CODE_IOS_WIDGETS: process.env.T3CODE_IOS_WIDGETS }
      : {}),
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(
  variant: string | undefined,
  options?: {
    readonly updatesUrl?: string | undefined;
    readonly fireShortcutUrl?: string | undefined;
    readonly personalTeam?: boolean;
    readonly personalTeamBundleId?: string | undefined;
    readonly iosApsEnvironment?: string | undefined;
    readonly iosWidgets?: string | undefined;
  },
) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  vi.stubEnv("T3CODE_MOBILE_UPDATES_URL", options?.updatesUrl);
  vi.stubEnv("T3CODE_MOBILE_FIRE_SHORTCUT_URL", options?.fireShortcutUrl);
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM", options?.personalTeam ? "1" : undefined);
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID", options?.personalTeamBundleId);
  vi.stubEnv("T3CODE_IOS_APS_ENVIRONMENT", options?.iosApsEnvironment);
  vi.stubEnv("T3CODE_IOS_WIDGETS", options?.iosWidgets);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it.each([undefined, "", "   "])(
  "uses the default Expo Updates URL when T3CODE_MOBILE_UPDATES_URL=%j",
  async (updatesUrl) => {
    const config = await loadConfig("production", { updatesUrl });
    expect(config.updates?.url).toBe("https://u.expo.dev/d763fcb8-d37c-41ea-a773-b54a0ab4a454");
  },
);

it("overrides the Expo Updates URL when T3CODE_MOBILE_UPDATES_URL is set", async () => {
  const config = await loadConfig("production", {
    updatesUrl: "  https://ota.example.ts.net/api/manifest  ",
  });
  expect(config.updates?.url).toBe("https://ota.example.ts.net/api/manifest");
});

it.each([
  "http://ota.example.ts.net/api/manifest",
  "ftp://ota.example.ts.net/api/manifest",
  "not-a-url",
  "https://",
  "https:ota.example.ts.net",
  "https:///ota.example.ts.net",
  "https://ota.example.ts.net/has space",
])("rejects invalid T3CODE_MOBILE_UPDATES_URL=%j", async (updatesUrl) => {
  await expect(loadConfig("production", { updatesUrl })).rejects.toThrow(
    "T3CODE_MOBILE_UPDATES_URL must be a valid https:// URL.",
  );
});

it.each([undefined, "", "   "])(
  "omits extra.fireShortcutUrl when T3CODE_MOBILE_FIRE_SHORTCUT_URL=%j",
  async (fireShortcutUrl) => {
    const config = await loadConfig("production", { fireShortcutUrl });
    expect(config.extra).not.toHaveProperty("fireShortcutUrl");
  },
);

it("sets extra.fireShortcutUrl when T3CODE_MOBILE_FIRE_SHORTCUT_URL is set", async () => {
  const icloudConfig = await loadConfig("production", {
    fireShortcutUrl: "  https://www.icloud.com/shortcuts/abc123  ",
  });
  expect(icloudConfig.extra?.fireShortcutUrl).toBe("https://www.icloud.com/shortcuts/abc123");

  const hostedConfig = await loadConfig("production", {
    fireShortcutUrl: "https://ota.example.ts.net/shortcuts/akivabot-fire-and-forget.shortcut",
  });
  expect(hostedConfig.extra?.fireShortcutUrl).toBe(
    "https://ota.example.ts.net/shortcuts/akivabot-fire-and-forget.shortcut",
  );
});

it.each([
  "http://www.icloud.com/shortcuts/abc123",
  "not-a-url",
  "https://",
  "https:icloud.com/shortcuts/abc123",
  "https:///shortcuts/abc123",
  "https://www.icloud.com/shortcuts/has space",
  "https://www.icloud.com/shortcuts/",
  "https://icloud.com/shortcuts/",
  "https://www.icloud.com/shortcuts/%20",
  "https://www.icloud.com/shortcuts/a/b",
  "https://www.icloud.com/photos/abc123",
  "https://drive.icloud.com/shortcuts/abc123",
  "https://drive.icloud.com/files/abc123",
])("rejects invalid T3CODE_MOBILE_FIRE_SHORTCUT_URL=%j", async (fireShortcutUrl) => {
  await expect(loadConfig("production", { fireShortcutUrl })).rejects.toThrow(
    "T3CODE_MOBILE_FIRE_SHORTCUT_URL must be a valid https:// URL",
  );
});

it("keeps aps-environment and background remote notifications when T3CODE_IOS_APS_ENVIRONMENT is set on personal-team builds", async () => {
  const withoutPush = await loadConfig("production", {
    personalTeam: true,
    personalTeamBundleId: "com.example.personal",
  });
  expect(withoutPush.extra?.iosApsEnvironment).toBeNull();
  expect(withoutPush.plugins).toContainEqual([
    "./plugins/withoutIosPersonalTeamCapabilities.cjs",
    { keepPushNotifications: false, keepAppGroups: false },
  ]);
  expect(withoutPush.plugins).toContainEqual([
    "expo-notifications",
    expect.objectContaining({ enableBackgroundRemoteNotifications: false }),
  ]);

  const devSignedRelease = await loadConfig("production", {
    personalTeam: true,
    personalTeamBundleId: "com.example.personal",
    iosApsEnvironment: "development",
  });
  expect(devSignedRelease.extra?.iosApsEnvironment).toBe("sandbox");
  expect(devSignedRelease.plugins).toContainEqual([
    "./plugins/withoutIosPersonalTeamCapabilities.cjs",
    { keepPushNotifications: true, keepAppGroups: false },
  ]);
  expect(devSignedRelease.plugins).toContainEqual([
    "expo-notifications",
    expect.objectContaining({
      mode: "development",
      enableBackgroundRemoteNotifications: true,
    }),
  ]);

  const distSignedRelease = await loadConfig("production", {
    personalTeam: true,
    personalTeamBundleId: "com.example.personal",
    iosApsEnvironment: "production",
  });
  expect(distSignedRelease.extra?.iosApsEnvironment).toBe("production");
  expect(distSignedRelease.plugins).toContainEqual([
    "expo-notifications",
    expect.objectContaining({
      mode: "production",
      enableBackgroundRemoteNotifications: true,
    }),
  ]);

  await expect(
    loadConfig("production", {
      personalTeam: true,
      personalTeamBundleId: "com.example.personal",
      iosApsEnvironment: "sandbox",
    }),
  ).rejects.toThrow("T3CODE_IOS_APS_ENVIRONMENT must be development or production.");
});

it("unlocks expo-widgets and App Groups on personal-team builds only when T3CODE_IOS_WIDGETS=1", async () => {
  const withoutWidgets = await loadConfig("production", {
    personalTeam: true,
    personalTeamBundleId: "com.akivasilver.akivabot",
  });
  expect(withoutWidgets.plugins).toContainEqual([
    "./plugins/withoutIosPersonalTeamCapabilities.cjs",
    { keepPushNotifications: false, keepAppGroups: false },
  ]);
  expect(withoutWidgets.plugins).not.toContain("./plugins/withWidgetLogoAsset.cjs");
  expect(
    withoutWidgets.plugins?.some((plugin) => Array.isArray(plugin) && plugin[0] === "expo-widgets"),
  ).toBe(false);
  expect(withoutWidgets.ios?.entitlements?.["keychain-access-groups"]).toEqual([
    "$(AppIdentifierPrefix)com.t3tools.t3code",
  ]);

  const disabledWidgets = await loadConfig("production", {
    personalTeam: true,
    personalTeamBundleId: "com.akivasilver.akivabot",
    iosWidgets: "0",
  });
  expect(disabledWidgets.plugins).toContainEqual([
    "./plugins/withoutIosPersonalTeamCapabilities.cjs",
    { keepPushNotifications: false, keepAppGroups: false },
  ]);
  expect(disabledWidgets.plugins).not.toContain("./plugins/withWidgetLogoAsset.cjs");
  expect(
    disabledWidgets.plugins?.some(
      (plugin) => Array.isArray(plugin) && plugin[0] === "expo-widgets",
    ),
  ).toBe(false);

  const withWidgets = await loadConfig("production", {
    personalTeam: true,
    personalTeamBundleId: "com.akivasilver.akivabot",
    iosWidgets: "1",
  });
  expect(withWidgets.plugins).toContainEqual([
    "./plugins/withoutIosPersonalTeamCapabilities.cjs",
    { keepPushNotifications: false, keepAppGroups: true },
  ]);
  const logoIndex = withWidgets.plugins?.indexOf("./plugins/withWidgetLogoAsset.cjs") ?? -1;
  const widgetsIndex =
    withWidgets.plugins?.findIndex(
      (plugin) => Array.isArray(plugin) && plugin[0] === "expo-widgets",
    ) ?? -1;
  expect(logoIndex).toBeGreaterThanOrEqual(0);
  expect(widgetsIndex).toBeGreaterThan(logoIndex);
  expect(withWidgets.plugins).toContainEqual([
    "expo-widgets",
    expect.objectContaining({
      bundleIdentifier: "com.akivasilver.akivabot.widgets",
      groupIdentifier: "group.com.akivasilver.akivabot",
    }),
  ]);
  expect(withWidgets.ios?.entitlements?.["keychain-access-groups"]).toEqual([
    "$(AppIdentifierPrefix)com.t3tools.t3code",
  ]);
});

it("keeps application-groups and aps-environment entitlements only when opted in via withoutIosPersonalTeamCapabilities", async () => {
  const requireFromMobile = NodeModule.createRequire(import.meta.url);
  const withoutIosPersonalTeamCapabilities = requireFromMobile(
    "./plugins/withoutIosPersonalTeamCapabilities.cjs",
  ) as (
    config: { readonly name: string; readonly slug: string },
    options?: { readonly keepPushNotifications?: boolean; readonly keepAppGroups?: boolean },
  ) => {
    readonly mods?: {
      readonly ios?: {
        readonly entitlements?: (modConfig: {
          modResults: Record<string, unknown>;
        }) => Promise<{ modResults: Record<string, unknown> }>;
      };
    };
  };

  const sampleEntitlements = () => ({
    "aps-environment": "development",
    "com.apple.developer.applesignin": ["Default"],
    "com.apple.security.application-groups": ["group.com.akivasilver.akivabot"],
    "com.apple.developer.associated-domains": ["applinks:app.t3.codes"],
    "keychain-access-groups": ["$(AppIdentifierPrefix)com.t3tools.t3code"],
  });

  const strippedDefault = await withoutIosPersonalTeamCapabilities({
    name: "Akiva Bot",
    slug: "t3-code",
  }).mods?.ios?.entitlements?.({ modResults: sampleEntitlements() });
  expect(strippedDefault?.modResults).toEqual({
    "keychain-access-groups": ["$(AppIdentifierPrefix)com.t3tools.t3code"],
  });

  const strippedExplicit = await withoutIosPersonalTeamCapabilities(
    { name: "Akiva Bot", slug: "t3-code" },
    { keepPushNotifications: false, keepAppGroups: false },
  ).mods?.ios?.entitlements?.({ modResults: sampleEntitlements() });
  expect(strippedExplicit?.modResults).toEqual({
    "keychain-access-groups": ["$(AppIdentifierPrefix)com.t3tools.t3code"],
  });

  const keptAppGroups = await withoutIosPersonalTeamCapabilities(
    { name: "Akiva Bot", slug: "t3-code" },
    { keepAppGroups: true },
  ).mods?.ios?.entitlements?.({ modResults: sampleEntitlements() });
  expect(keptAppGroups?.modResults).toEqual({
    "com.apple.security.application-groups": ["group.com.akivasilver.akivabot"],
    "keychain-access-groups": ["$(AppIdentifierPrefix)com.t3tools.t3code"],
  });

  const keptBoth = await withoutIosPersonalTeamCapabilities(
    { name: "Akiva Bot", slug: "t3-code" },
    { keepPushNotifications: true, keepAppGroups: true },
  ).mods?.ios?.entitlements?.({ modResults: sampleEntitlements() });
  expect(keptBoth?.modResults).toEqual({
    "aps-environment": "development",
    "com.apple.security.application-groups": ["group.com.akivasilver.akivabot"],
    "keychain-access-groups": ["$(AppIdentifierPrefix)com.t3tools.t3code"],
  });
});

it("enables background audio recording and playback in expo-audio plugin options", async () => {
  const config = await loadConfig("production");
  expect(config.plugins).toContainEqual([
    "expo-audio",
    expect.objectContaining({
      enableBackgroundPlayback: true,
      enableBackgroundRecording: true,
    }),
  ]);
});
