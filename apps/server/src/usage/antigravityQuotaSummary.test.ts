import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  antigravityAccountFingerprint,
  antigravitySummaryWindows,
  antigravityUserAgent,
} from "./antigravityQuotaSummary.ts";

describe("antigravityQuotaSummary", () => {
  const requestedAt = Date.parse("2026-11-01T12:00:00.000Z");

  it("formats the Antigravity hub user agent for platform and architecture", () => {
    expect(antigravityUserAgent("linux", "x64")).toBe(
      "antigravity/hub/2.24.0 (aidev_client; os_type=linux; arch=x64; cl=963137146)",
    );
  });

  it.effect("hashes the Google user id into a stable account fingerprint", () =>
    Effect.gen(function* () {
      const fingerprint = yield* antigravityAccountFingerprint({ id: "google-42" }).pipe(
        Effect.provide(NodeCrypto.layerDigest),
      );
      expect(fingerprint).toBe("136d4952771fd67a3600053f37492cbd05828712e0b1c89ebab03d4c22ab6554");
    }),
  );

  it.effect("parses grouped Gemini, Argon, Carbon, and shared 3p buckets", () =>
    Effect.gen(function* () {
      const windows = yield* antigravitySummaryWindows(
        {
          groups: [
            {
              displayName: "Gemini Models",
              buckets: [
                {
                  bucketId: "gemini-5h",
                  window: "5h",
                  remainingFraction: 0.75,
                  resetTime: "2026-11-01T17:00:00Z",
                },
                {
                  bucketId: "gemini-weekly",
                  window: "weekly",
                  remainingFraction: 0.5,
                  resetTime: "2026-11-08T12:00:00Z",
                },
              ],
            },
            {
              displayName: "Gemini Argon",
              buckets: [
                {
                  bucketId: "gemini-argon-5h",
                  window: "5h",
                  remainingFraction: 0.8,
                  resetTime: "2026-11-01T16:00:00Z",
                },
              ],
            },
            {
              buckets: [
                {
                  bucketId: "gemini-carbon-weekly",
                  window: "weekly",
                  remainingFraction: 0.9,
                  resetTime: "2026-11-07T12:00:00Z",
                },
              ],
            },
            {
              displayName: "Claude and GPT models",
              buckets: [
                {
                  bucketId: "3p-5h",
                  window: "5h",
                  remainingFraction: 1,
                  // Rolling untouched reset within 60 seconds of requestedAt + 5h.
                  resetTime: "2026-11-01T17:00:59Z",
                },
                {
                  bucketId: "3p-weekly",
                  window: "weekly",
                  remainingFraction: 0.6,
                  resetTime: "2026-11-06T12:00:00Z",
                },
              ],
            },
          ],
        },
        requestedAt,
      );
      expect(windows).toEqual([
        {
          id: "gemini-5h",
          label: "Gemini · 5-hour",
          kind: "session",
          usedPercent: 25,
          resetsAt: "2026-11-01T17:00:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "gemini-weekly",
          label: "Gemini · Weekly",
          kind: "weekly",
          usedPercent: 50,
          resetsAt: "2026-11-08T12:00:00.000Z",
          windowDurationMins: 10080,
        },
        {
          id: "gemini-argon-5h",
          label: "Gemini Argon · 5-hour",
          kind: "session",
          usedPercent: 19.999999999999996,
          resetsAt: "2026-11-01T16:00:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "gemini-carbon-weekly",
          label: "Gemini Carbon · Weekly",
          kind: "weekly",
          usedPercent: 9.999999999999998,
          resetsAt: "2026-11-07T12:00:00.000Z",
          windowDurationMins: 10080,
        },
        {
          id: "3p-5h",
          label: "Claude & GPT (shared) · 5-hour",
          kind: "session",
          usedPercent: 0,
          windowDurationMins: 300,
        },
        {
          id: "3p-weekly",
          label: "Claude & GPT (shared) · Weekly",
          kind: "weekly",
          usedPercent: 40,
          resetsAt: "2026-11-06T12:00:00.000Z",
          windowDurationMins: 10080,
        },
      ]);
    }),
  );

  it.effect(
    "keeps resets past the 60s tolerance, skips disabled buckets, and clamps fractions",
    () =>
      Effect.gen(function* () {
        const windows = yield* antigravitySummaryWindows(
          {
            buckets: [
              {
                bucketId: "gemini-5h",
                window: "5h",
                remainingFraction: 1,
                resetTime: "2026-11-01T17:01:01Z",
              },
              {
                bucketId: "3p-weekly",
                window: "weekly",
                remainingFraction: -0.25,
                resetTime: "2026-11-08T12:00:00Z",
              },
              {
                bucketId: "disabled-bucket",
                window: "5h",
                remainingFraction: 0.5,
                disabled: true,
              },
              {
                bucketId: "missing-fraction",
                window: "5h",
              },
            ],
          },
          requestedAt,
        );
        expect(windows).toEqual([
          {
            id: "gemini-5h",
            label: "Gemini · 5-hour",
            kind: "session",
            usedPercent: 0,
            resetsAt: "2026-11-01T17:01:01.000Z",
            windowDurationMins: 300,
          },
          {
            id: "3p-weekly",
            label: "Claude & GPT (shared) · Weekly",
            kind: "weekly",
            usedPercent: 100,
            resetsAt: "2026-11-08T12:00:00.000Z",
            windowDurationMins: 10080,
          },
        ]);
      }),
  );
});
