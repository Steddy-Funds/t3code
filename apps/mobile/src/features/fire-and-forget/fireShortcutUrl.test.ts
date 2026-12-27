import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_FIRE_SHORTCUT_FILENAME,
  isDirectShortcutLink,
  resolveFireShortcutUrl,
} from "./fireShortcutUrl";

describe("resolveFireShortcutUrl", () => {
  it("prefers a valid https extra.fireShortcutUrl and trims whitespace", () => {
    expect(
      resolveFireShortcutUrl({
        extra: { fireShortcutUrl: "  https://www.icloud.com/shortcuts/abc123  " },
        updates: { url: "https://steddy-compute.tail43a582.ts.net:8444/ota/manifest" },
      }),
    ).toBe("https://www.icloud.com/shortcuts/abc123");
    expect(
      resolveFireShortcutUrl({
        extra: { fireShortcutUrl: "https://icloud.com/shortcuts/abc123/" },
      }),
    ).toBe("https://icloud.com/shortcuts/abc123/");
    expect(
      resolveFireShortcutUrl({
        extra: {
          fireShortcutUrl: "https://cdn.example.com/custom/akivabot-fire-and-forget.shortcut",
        },
      }),
    ).toBe("https://cdn.example.com/custom/akivabot-fire-and-forget.shortcut");
  });

  it("derives the hosted shortcut URL from a self-hosted /ota/manifest updates URL", () => {
    expect(
      resolveFireShortcutUrl({
        updates: { url: "https://steddy-compute.tail43a582.ts.net:8444/ota/manifest" },
      }),
    ).toBe(
      `https://steddy-compute.tail43a582.ts.net:8444/shortcuts/${DEFAULT_FIRE_SHORTCUT_FILENAME}`,
    );

    expect(
      resolveFireShortcutUrl({
        updates: { url: "https://ota.example.com/akiva/ota/manifest?channel=prod" },
      }),
    ).toBe(`https://ota.example.com/akiva/shortcuts/${DEFAULT_FIRE_SHORTCUT_FILENAME}`);
  });

  it("returns null for u.expo.dev or non-/ota/manifest updates URLs", () => {
    expect(
      resolveFireShortcutUrl({
        updates: { url: "https://u.expo.dev/d763fcb8-d37c-41ea-a773-b54a0ab4a454" },
      }),
    ).toBeNull();
    expect(
      resolveFireShortcutUrl({
        updates: { url: "https://u.expo.dev/ota/manifest" },
      }),
    ).toBeNull();
    expect(
      resolveFireShortcutUrl({
        updates: { url: "https://ota.example.com/api/manifest" },
      }),
    ).toBeNull();
    expect(resolveFireShortcutUrl(null)).toBeNull();
    expect(resolveFireShortcutUrl(undefined)).toBeNull();
  });

  it.each([
    "http://www.icloud.com/shortcuts/abc123",
    "ftp://ota.example.com/shortcut",
    "not-a-url",
    "https://",
    "https:www.icloud.com/shortcuts/abc123",
    "https:///shortcuts/abc123",
    "https://www.icloud.com/shortcuts/has space",
    "",
    "   ",
  ])("rejects invalid or non-https URL %j", (badUrl) => {
    expect(resolveFireShortcutUrl({ extra: { fireShortcutUrl: badUrl } })).toBeNull();
    expect(resolveFireShortcutUrl({ updates: { url: badUrl } })).toBeNull();
    expect(
      resolveFireShortcutUrl({
        extra: { fireShortcutUrl: badUrl },
        updates: { url: "https://ota.example.com/ota/manifest" },
      }),
    ).toBe(`https://ota.example.com/shortcuts/${DEFAULT_FIRE_SHORTCUT_FILENAME}`);
  });
  it.each([
    "https://www.icloud.com/shortcuts/",
    "https://icloud.com/shortcuts/",
    "https://www.icloud.com/shortcuts",
    "https://www.icloud.com/shortcuts/%20",
    "https://www.icloud.com/shortcuts/a/b",
    "https://www.icloud.com/photos/abc123",
    "https://drive.icloud.com/shortcuts/abc123",
    "https://drive.icloud.com/files/abc123",
    "https://mail.icloud.com/shortcuts/",
  ])("rejects invalid iCloud shortcut URL %j", (badIcloudUrl) => {
    expect(resolveFireShortcutUrl({ extra: { fireShortcutUrl: badIcloudUrl } })).toBeNull();
    expect(isDirectShortcutLink(badIcloudUrl)).toBe(false);
    expect(
      resolveFireShortcutUrl({
        extra: { fireShortcutUrl: badIcloudUrl },
        updates: { url: "https://ota.example.com/ota/manifest" },
      }),
    ).toBe(`https://ota.example.com/shortcuts/${DEFAULT_FIRE_SHORTCUT_FILENAME}`);
  });
});

describe("isDirectShortcutLink", () => {
  it.each([
    ["https://www.icloud.com/shortcuts/abc123", true],
    ["https://www.icloud.com/shortcuts/abc123/", true],
    ["https://icloud.com/shortcuts/abc123", true],
    ["https://WWW.ICLOUD.COM/shortcuts/abc123", true],
    ["https://www.icloud.com/shortcuts/", false],
    ["https://icloud.com/shortcuts/", false],
    ["https://www.icloud.com/shortcuts/a/b", false],
    ["https://drive.icloud.com/shortcuts/abc123", false],
    ["http://www.icloud.com/shortcuts/abc123", false],
    ["https://www.icloud.com/photos/abc123", false],
    ["https://evil-icloud.com/shortcuts/abc123", false],
    [
      "https://steddy-compute.tail43a582.ts.net:8444/shortcuts/akivabot-fire-and-forget.shortcut",
      false,
    ],
    ["not-a-url", false],
  ])("classifies %j as %s", (url, expected) => {
    expect(isDirectShortcutLink(url)).toBe(expected);
  });
});
