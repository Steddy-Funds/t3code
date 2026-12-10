import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_SNOOZE_REASONS,
  ServedSiteId,
  ThreadId,
  type ServedSite,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";

import { servedSiteUrl } from "./servedSites.ts";
import {
  isPlacedSidebarSection,
  promptSnoozeReasons,
  pullRequestShelfMatches,
  resolveSidebarDetailsVisibility,
  resolveSidebarThreadSection,
  setSidebarDetailsItem,
  shortProjectDisplayNames,
  showsAgentBadge,
  snoozeChoiceOrigin,
  snoozeReasonAnswer,
  sortThreadsByBurnRate,
  threadWatchesPullRequest,
} from "./threadShelves.ts";

function prLink(
  overrides: Partial<Pick<ThreadPullRequestLink, "watch" | "source" | "snapshot">> = {},
): Pick<ThreadPullRequestLink, "watch" | "source" | "snapshot"> {
  return {
    watch: {
      startedAt: "2026-12-10T00:00:00.000Z",
      headSha: "abc",
      failedChecks: [],
      passed: false,
      passedChecks: [],
      remarksThrough: "2026-12-10T00:00:00.000Z",
      remarkIds: [],
      conflicting: false,
      wakes: 0,
    },
    source: "manual",
    snapshot: {
      state: "open",
      isDraft: false,
      title: "Fix",
      baseBranch: "main",
      headBranch: "feat",
      updatedAt: "2026-12-10T00:00:00.000Z",
      syncedAt: "2026-12-10T00:00:00.000Z",
    },
    ...overrides,
  };
}

describe("threadShelves", () => {
  it("resolves sidebar section precedence matching desktop", () => {
    expect(
      resolveSidebarThreadSection({
        backgrounded: true,
        snoozed: true,
        settled: false,
        pinned: true,
      }),
    ).toBe("backgrounded");
    expect(
      resolveSidebarThreadSection({
        backgrounded: true,
        snoozed: false,
        settled: true,
        pinned: false,
      }),
    ).toBe("settled");
    expect(
      resolveSidebarThreadSection({
        backgrounded: false,
        snoozed: true,
        settled: true,
        pinned: true,
      }),
    ).toBe("snoozed");
    expect(
      resolveSidebarThreadSection({
        backgrounded: false,
        snoozed: false,
        settled: false,
        pinned: true,
      }),
    ).toBe("pinned");
    expect(
      resolveSidebarThreadSection({
        backgrounded: false,
        snoozed: false,
        settled: false,
        pinned: false,
      }),
    ).toBe("active");
    expect(isPlacedSidebarSection("review")).toBe(true);
    expect(isPlacedSidebarSection("working")).toBe(true);
    expect(isPlacedSidebarSection("backgrounded")).toBe(false);
  });

  it("matches watched open/draft PRs and excludes merged or dismissed links", () => {
    const open = { pullRequests: [prLink()] };
    const draft = {
      pullRequests: [prLink({ snapshot: { ...prLink().snapshot!, isDraft: true } })],
    };
    const merged = {
      pullRequests: [prLink({ snapshot: { ...prLink().snapshot!, state: "merged" } })],
    };
    const dismissed = { pullRequests: [prLink({ source: "stack-dismissed" })] };
    const unwatched = { pullRequests: [prLink({ watch: undefined })] };

    expect(threadWatchesPullRequest(open)).toBe(true);
    expect(threadWatchesPullRequest(draft)).toBe(true);
    expect(threadWatchesPullRequest(merged)).toBe(false);
    expect(threadWatchesPullRequest(dismissed)).toBe(false);
    expect(threadWatchesPullRequest(unwatched)).toBe(false);

    expect(pullRequestShelfMatches(open, "all")).toBe(true);
    expect(pullRequestShelfMatches(open, "open")).toBe(true);
    expect(pullRequestShelfMatches(open, "draft")).toBe(false);
    expect(pullRequestShelfMatches(draft, "draft")).toBe(true);
    expect(pullRequestShelfMatches(draft, "open")).toBe(false);
  });

  it("sorts hottest burn rates first while preserving order for unmeasured threads", () => {
    const items = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
    const rates = new Map([
      ["c", 120_000],
      ["b", 40_000],
    ]);
    expect(sortThreadsByBurnRate(items, rates, (item) => item.id).map((i) => i.id)).toEqual([
      "c",
      "b",
      "a",
      "d",
    ]);
    expect(sortThreadsByBurnRate(items, new Map(), (item) => item.id)).toBe(items);
  });

  it("drops project owner unless two projects share the same repo name", () => {
    const map = shortProjectDisplayNames([
      "Steddy-Funds/t3code",
      "pingdotgg/t3code",
      "Steddy-Funds/agentic",
      "plain",
    ]);
    expect(map.get("Steddy-Funds/t3code")).toBe("Steddy-Funds/t3code");
    expect(map.get("pingdotgg/t3code")).toBe("pingdotgg/t3code");
    expect(map.get("Steddy-Funds/agentic")).toBe("agentic");
    expect(map.get("plain")).toBe("plain");
  });

  it("resolves and stores sparse sidebar detail visibility", () => {
    expect(resolveSidebarDetailsVisibility({ sidebarDetailsItems: {} })).toEqual({
      branch: true,
      model: true,
      machine: true,
      agentLineage: false,
    });
    const hiddenBranch = setSidebarDetailsItem({ sidebarDetailsItems: {} }, "branch", false);
    expect(hiddenBranch).toEqual({ branch: false });
    expect(setSidebarDetailsItem({ sidebarDetailsItems: hiddenBranch }, "branch", true)).toEqual(
      {},
    );
    const fullLineage = setSidebarDetailsItem({ sidebarDetailsItems: {} }, "agentLineage", true);
    expect(fullLineage).toEqual({ agentLineage: true });
    expect(resolveSidebarDetailsVisibility({ sidebarDetailsItems: fullLineage }).agentLineage).toBe(
      true,
    );
  });

  it("applies showsAgentBadge thresholds for active vs full lineage", () => {
    expect(showsAgentBadge({ live: 1, size: 1, descendantsLive: 0 }, false)).toBe(false);
    expect(showsAgentBadge({ live: 2, size: 2, descendantsLive: 1 }, false)).toBe(true);
    expect(showsAgentBadge({ live: 0, size: 2, descendantsLive: 0 }, false)).toBe(false);
    expect(showsAgentBadge({ live: 0, size: 2, descendantsLive: 0 }, true)).toBe(true);
    expect(showsAgentBadge({ live: 1, size: 1, descendantsLive: 0 }, true)).toBe(false);
  });

  it("handles snooze reason helpers and servedSiteUrl", () => {
    expect(promptSnoozeReasons([])).toEqual(DEFAULT_SNOOZE_REASONS);
    expect(snoozeChoiceOrigin({ snoozedUntil: "2026-12-10T01:00:00Z" })).toEqual({
      picker: "custom",
    });
    expect(
      snoozeChoiceOrigin({ snoozedUntil: "2026-12-10T01:00:00Z", label: "In 1 hour" }),
    ).toEqual({ picker: "preset", presetLabel: "In 1 hour" });
    expect(snoozeReasonAnswer({ id: "other", label: "Other", shown: true }, "  note  ")).toEqual({
      id: "other",
      label: "Other",
      note: "note",
    });
    expect(snoozeReasonAnswer({ id: "later", label: "Later", shown: true }, "   ")).toEqual({
      id: "later",
      label: "Later",
    });

    const baseSite: ServedSite = {
      id: ServedSiteId.make("s1"),
      name: "app",
      threadId: ThreadId.make("t1"),
      projectCwd: "/tmp/app",
      localPort: 3000,
      visibility: "tailnet",
      tailnetUrl: "https://box.ts.net:3000",
      publicUrl: "https://pub.example.com",
      servePort: 3000,
      status: "live",
      pids: [],
      stopCommand: null,
      removedReason: null,
      lastError: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      removedAt: null,
    };
    expect(servedSiteUrl(baseSite)).toBe("https://box.ts.net:3000");
    expect(servedSiteUrl({ ...baseSite, visibility: "public" })).toBe("https://pub.example.com");
    expect(servedSiteUrl({ ...baseSite, visibility: "public", publicUrl: null })).toBe(
      "https://box.ts.net:3000",
    );
  });
});
