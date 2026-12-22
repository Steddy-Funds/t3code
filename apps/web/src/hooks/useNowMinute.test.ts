import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { budgetDraft, budgetPolicy } from "../components/compute/sandbox.logic";
import { useNowMinuteMs } from "./useNowMinute";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each(["America/New_York", "Asia/Tokyo"])("starts new spending limits now in %s", (zone) => {
  vi.stubEnv("TZ", zone);
  vi.useFakeTimers({ now: Date.parse("2026-12-22T00:55:30Z") });
  const now = Number(renderToStaticMarkup(createElement(() => String(useNowMinuteMs()))));
  expect(new Date(now).toISOString()).toBe("2026-12-22T00:55:00.000Z");
  const policy = budgetPolicy({ ...budgetDraft(undefined), lastDay: "2026-12-31" }, undefined, now);
  expect(new Date(policy!.startsAtMs).toISOString()).toBe("2026-12-22T00:00:00.000Z");
});
