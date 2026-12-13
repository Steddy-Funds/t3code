import { ServedSiteId, ThreadId, type ServedSite } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { servedSiteHostLabel, servedSiteStatusLabel } from "./threadServedSites";

function makeSite(overrides: Partial<ServedSite> = {}): ServedSite {
  return {
    id: ServedSiteId.make("site-1"),
    name: "web",
    threadId: ThreadId.make("thread-1"),
    projectCwd: "/work/app",
    localPort: 3000,
    pids: [],
    visibility: "tailnet",
    tailnetUrl: "https://box.tailnet.ts.net:3000",
    publicUrl: null,
    servePort: 3000,
    stopCommand: null,
    status: "live",
    removedReason: null,
    lastError: null,
    createdAt: "2026-12-10T00:00:00.000Z",
    removedAt: null,
    ...overrides,
  };
}

describe("ThreadServedSitesBar helpers", () => {
  it("extracts host labels from served site URLs", () => {
    expect(servedSiteHostLabel("https://box.tailnet.ts.net:3000/app")).toBe(
      "box.tailnet.ts.net:3000",
    );
    expect(servedSiteHostLabel(null)).toBeNull();
    expect(servedSiteHostLabel("not-a-url")).toBe("not-a-url");
  });

  it("maps served site lifecycle states to compact status labels", () => {
    expect(servedSiteStatusLabel(makeSite())).toBeNull();
    expect(servedSiteStatusLabel(makeSite({ status: "publishing" }))).toBe("Publishing");
    expect(servedSiteStatusLabel(makeSite({ status: "stopping" }))).toBe("Stopping");
    expect(servedSiteStatusLabel(makeSite({ status: "stopping", awaitingExit: true }))).toBe(
      "Waiting",
    );
    expect(servedSiteStatusLabel(makeSite({ status: "failed" }))).toBe("Failed");
    expect(
      servedSiteStatusLabel(makeSite({ status: "removed", removedReason: "pids-exited" })),
    ).toBe("Exited");
    expect(
      servedSiteStatusLabel(makeSite({ status: "removed", removedReason: "stop-command" })),
    ).toBe("Stopped");
    expect(servedSiteStatusLabel(makeSite({ status: "live", removedReason: "stopped" }))).toBe(
      "Taking down",
    );
  });
});
