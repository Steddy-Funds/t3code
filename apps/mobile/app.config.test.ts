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
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(
  variant: string | undefined,
  options?: { readonly updatesUrl?: string | undefined },
) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  vi.stubEnv("T3CODE_MOBILE_UPDATES_URL", options?.updatesUrl);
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
