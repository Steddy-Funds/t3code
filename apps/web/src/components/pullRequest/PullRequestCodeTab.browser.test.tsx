import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type ClientSettings,
  type PullRequestDetailView,
  type PullRequestDiffResult,
  type PullRequestReviewThread,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import type { ComponentProps } from "react";

import "~/index.css";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";

import "~/index.css";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

const diffAtoms = await vi.hoisted(async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const filePatch = (path: string, addition = "after()") =>
    [
      `diff --git a/${path} b/${path}`,
      "index 1111111..2222222 100644",
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1,6 +1,6 @@",
      "-before()",
      `+${addition}`,
      " one()",
      " two()",
      " three()",
      " four()",
      " five()",
      "",
    ].join("\n");
  const firstPage: PullRequestDiffResult = {
    patch: filePatch("a.ts"),
    truncated: false,
    nextCursor: null,
  };
  const sbsPages: Record<string, PullRequestDiffResult> = {
    first: {
      patch: Array.from({ length: 40 }, (_, index) => filePatch(`early-${index}.ts`)).join(""),
      truncated: true,
      nextCursor: "page-2",
    },
    lone: { patch: filePatch("alone.ts"), truncated: true, nextCursor: "page-2" },
    "page-2": { patch: filePatch("late.ts"), truncated: false, nextCursor: null },
  };
  const pagedDiffAtom = Atom.family((shortPages: boolean) => {
    const pages: Record<string, PullRequestDiffResult> = {
      first: {
        patch: Array.from({ length: shortPages ? 2 : 40 }, (_, index) =>
          filePatch(index === 1 ? "early-1.test.ts" : `early-${index}.ts`),
        ).join(""),
        truncated: true,
        nextCursor: "page-2",
      },
      "page-2": {
        patch: (shortPages ? filePatch("late.ts") : "") + filePatch("late.test.ts"),
        truncated: false,
        nextCursor: null,
      },
    };
    return Atom.family((cursor: string) => Atom.make(AsyncResult.success(pages[cursor]!)));
  });
  return {
    // An environment query whose refetch returns equal content hands back the previous value
    // itself, so a refresh publishes a new result around the very same page.
    diffAtom: Atom.make(() => AsyncResult.success(firstPage)),
    whitespaceOnlyDiffAtom: Atom.make(
      AsyncResult.success({ ...firstPage, patch: filePatch("a.ts", "  before()") }),
    ),
    onlyTestFilesDiffAtom: Atom.make(
      AsyncResult.success({ ...firstPage, patch: filePatch("a.test.ts") }),
    ),
    leadingSpaceDiffAtom: Atom.make(
      AsyncResult.success({
        ...firstPage,
        patch: [" note.txt", "note.txt"]
          .map((path) =>
            [
              `diff --git a/${path} b/${path}`,
              "new file mode 100644",
              "--- /dev/null",
              `+++ b/${path}`,
              "@@ -0,0 +1 @@",
              `+Added ${JSON.stringify(path)}`,
              "",
            ].join("\n"),
          )
          .join(""),
      }),
    ),
    testFileDiffAtom: Atom.make(() =>
      AsyncResult.success({
        patch:
          filePatch("early-0.ts") +
          filePatch("early-1.test.ts", "testOnly()") +
          filePatch("early-2.generated.ts") +
          (mocks.refreshed ? filePatch("early-3.ts") : ""),
        truncated: false,
        nextCursor: null,
      }),
    ),
    pagedDiffAtom,
    sbsPagedDiffAtom: Atom.family((cursor: string) =>
      Atom.make(() => AsyncResult.success(sbsPages[cursor]!)),
    ),
  };
});
const {
  sbsPagedDiffAtom,
  diffAtom,
  whitespaceOnlyDiffAtom,
  onlyTestFilesDiffAtom,
  leadingSpaceDiffAtom,
  testFileDiffAtom,
  pagedDiffAtom,
} = diffAtoms;

const mocks = vi.hoisted(() => ({
  paged: false,
  shortPages: false,
  sbsPages: null as "first" | "lone" | null,
  withTestFile: false,
  onlyTestFiles: false,
  whitespaceOnly: false,
  withLeadingSpaceFile: false,
  refreshed: false,
  diffCommits: [] as Array<string | undefined>,
  diffCursors: [] as Array<string | undefined>,
  viewedPaths: null as ReadonlySet<string> | null,
  viewedListeners: new Set<() => void>(),
  fileContents: vi.fn(),
  updateClientSettings: vi.fn(),
}));

function deliverViewedPaths(paths: ReadonlySet<string> | null) {
  mocks.viewedPaths = paths;
  for (const listener of mocks.viewedListeners) listener();
}

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) =>
    command === "diffFileContents" ? mocks.fileContents : vi.fn()) as never,
}));
vi.mock(import("./usePullRequestFilesViewed"), async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    mocks.viewedListeners.add(listener);
    return () => mocks.viewedListeners.delete(listener);
  };
  return {
    usePullRequestFilesViewed: () => {
      const viewedPaths = useSyncExternalStore(subscribe, () => mocks.viewedPaths);
      return {
        enabled: viewedPaths !== null,
        viewedCount: viewedPaths?.size ?? 0,
        isViewed: (path: string) => viewedPaths?.has(path) === true,
        isStale: () => false,
        setViewed: (path: string, viewed: boolean) => {
          const next = new Set(mocks.viewedPaths);
          if (viewed) next.add(path);
          else next.delete(path);
          deliverViewedPaths(next);
        },
        truncated: false,
        error: null,
        refresh: () => {},
      };
    },
  };
});
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      diffFileContents: "diffFileContents" as never,
      diff: (({ input }: { input: { cursor?: string; commit?: string } }) => {
        mocks.diffCommits.push(input.commit);
        mocks.diffCursors.push(input.cursor);
        if (mocks.sbsPages !== null) return sbsPagedDiffAtom(input.cursor ?? mocks.sbsPages);
        if (mocks.paged) return pagedDiffAtom(mocks.shortPages)(input.cursor ?? "first");
        if (mocks.onlyTestFiles) return onlyTestFilesDiffAtom;
        if (mocks.whitespaceOnly) return whitespaceOnlyDiffAtom;
        if (mocks.withLeadingSpaceFile) return leadingSpaceDiffAtom;
        return mocks.withTestFile ? testFileDiffAtom : diffAtom;
      }) as never,
    },
  };
});
// A real write would reach the settings file and not reach this test's snapshot.
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  updateClientSettings: mocks.updateClientSettings as never,
}));
// The real tree lives in a shadow root; a stub keeps what the tab hands it reachable.
vi.mock(import("../diffs/DiffFileTree"), () => ({
  DiffFileTree: (({ entries, onSelectFile, footer }: ComponentProps<typeof DiffFileTree>) => (
    <div>
      {entries.map((entry) => (
        <button key={entry.path} type="button" onClick={() => onSelectFile(entry.path)}>
          {`tree:${entry.path}`}
        </button>
      ))}
      {footer}
    </div>
  )) as never,
}));

import type { DiffFileTree } from "../diffs/DiffFileTree";
import { render, stubGlobal, type Screen } from "../../../test/render";

import PullRequestCodeTab from "./PullRequestCodeTab";
import { pullRequestReviewKey, usePullRequestReviewStore } from "./pullRequestReviewStore";

const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Test pull request",
  body: "",
  url: "https://github.com/owner/repo/pull/1",
  author: { login: "author", name: null, avatarUrl: null },
  viewer: "author",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    diff: true,
    comment: false,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: false, comment: false },
  },
  viewerPermissions: {
    actions: [],
    comment: false,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
};

// The whole file behind a.ts's hunk (old lines 1-6, new lines 1-6), plus lines it leaves out.
const OLD_CONTENTS = [
  "before()",
  "one()",
  "two()",
  "three()",
  "four()",
  "five()",
  "six()",
  "seven()",
  "eight()",
  "nine()",
].join("\n");
const NEW_CONTENTS = OLD_CONTENTS.replace("before()", "after()");

function setup({ paged, sbsPages = null }: { paged: boolean; sbsPages?: "first" | "lone" | null }) {
  window.localStorage.removeItem("t3code.diffHideTestFiles");
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  mocks.paged = paged;
  mocks.shortPages = false;
  mocks.sbsPages = sbsPages;
  mocks.withTestFile = false;
  mocks.onlyTestFiles = false;
  mocks.whitespaceOnly = false;
  mocks.withLeadingSpaceFile = false;
  mocks.refreshed = false;
  mocks.diffCommits = [];
  mocks.diffCursors = [];
  mocks.viewedPaths = null;
  mocks.viewedListeners.clear();
  mocks.updateClientSettings.mockReset();
  mocks.fileContents.mockReset();
  mocks.fileContents.mockResolvedValue({
    _tag: "Success",
    value: { oldContents: OLD_CONTENTS, newContents: NEW_CONTENTS },
  });
  // The tab remembers folds and scroll per pull request for the session; each test starts fresh.
  const environmentId = EnvironmentId.make(expect.getState().currentTestName ?? "environment");
  return { environmentId, tab: tabIn(environmentId) };
}

const tabIn =
  (environmentId: EnvironmentId) =>
  (
    refreshToken: number,
    revealRequest: { readonly path: string; readonly nonce: number } | null = null,
    revealUrl?: string,
    onRevealSettled?: (url: string) => void,
    reviewThreads?: PullRequestDetailView["reviewThreads"],
  ) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={detail}
      detail={{
        ...detail,
        changedFiles: mocks.paged
          ? mocks.shortPages
            ? 4
            : 41
          : mocks.withLeadingSpaceFile
            ? 2
            : 1,
        capabilities: { ...detail.capabilities, viewedFiles: "host" },
        ...(reviewThreads ? { reviewThreads } : {}),
      }}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      refreshToken={refreshToken}
      revealRequest={revealRequest}
      revealUrl={revealUrl}
      onRevealSettled={onRevealSettled}
    />
  );

it("keeps the diff after a refresh that brings back the same page", async () => {
  const { tab } = setup({ paged: false });
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();

  await screen.rerender(tab(1));

  await expect
    .element(screen.getByText("This pull request has no file changes."))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
});

it("restores saved Viewed folds, follows cleared marks, and allows explicit expansion", async () => {
  const { tab } = setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  mocks.viewedPaths = new Set(["a.ts"]);
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).toBeChecked();
  await expect
    .element(screen.getByRole("button", { name: "Expand diff", exact: true }))
    .toHaveAttribute("aria-expanded", "false");

  await screen.getByRole("button", { name: "Expand diff", exact: true }).click();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  screen.getByRole("checkbox", { name: "Viewed" }).element().focus();
  await userEvent.keyboard(" ");
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).not.toBeChecked();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  screen.getByRole("checkbox", { name: "Viewed" }).element().focus();
  await userEvent.keyboard(" ");
  await expect
    .element(screen.getByRole("button", { name: "Expand diff", exact: true }))
    .toHaveAttribute("aria-expanded", "false");

  deliverViewedPaths(new Set());
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).not.toBeChecked();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  deliverViewedPaths(new Set(["a.ts"]));
  await expect
    .element(screen.getByRole("button", { name: "Expand diff", exact: true }))
    .toHaveAttribute("aria-expanded", "false");
  await screen.getByRole("button", { name: "Expand all files", exact: true }).click();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();

  // A remount, as after a thread switch, keeps the folds the reader left.
  await screen.rerender(<div />);
  await screen.rerender(tab(1));
  await expect
    .element(screen.getByRole("button", { name: "Collapse diff", exact: true }))
    .toHaveAttribute("aria-expanded", "true");
});

function pagedContainer() {
  const container = document.createElement("div");
  container.className = "flex h-[500px] w-[900px]";
  return container;
}

async function expectFileHeaderShown(
  screen: Awaited<ReturnType<typeof render>>,
  container: HTMLElement,
  path: string,
) {
  const header = screen.getByText(path, { exact: true }).first();
  await expect.element(header).toBeInTheDocument();
  await vi.waitFor(() => {
    const bounds = container.querySelector(".diff-render-surface")!.getBoundingClientRect();
    const { top, bottom } = header.element().getBoundingClientRect();
    expect(top).toBeGreaterThanOrEqual(bounds.top);
    expect(bottom).toBeLessThanOrEqual(bounds.bottom);
  });
}

it("scrolls to a file asked for as the tab opens", async () => {
  const { tab } = setup({ paged: true });
  const container = pagedContainer();
  await using screen = await render(tab(0, { path: "early-39.ts", nonce: 1 }), { container });

  await expectFileHeaderShown(screen, container, "early-39.ts");
});

// regression: #42199 an agent's push re-keyed every file and dropped the comment being typed
it("keeps an unfinished inline comment when a background refresh changes another file", async () => {
  const { environmentId } = setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const reviewable = {
    ...detail,
    capabilities: {
      ...detail.capabilities,
      review: { ...detail.capabilities.review, inlineComment: true },
    },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
  };
  const reviewTab = (backgroundRefreshToken: number) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={reviewable}
      detail={reviewable}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      backgroundRefreshToken={backgroundRefreshToken}
    />
  );
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(reviewTab(0), { container });
  const header = screen.getByText("early-0.ts", { exact: true }).first();
  await expect.element(header).toBeVisible();
  const root = header.element().getRootNode() as ShadowRoot;
  await userEvent.click(root.querySelector<HTMLElement>('[data-column-number="1"]')!);
  const input = () => screen.getByRole("textbox", { name: "Comment on lines early-0.ts:1" });
  await input().fill("Unsent review note");

  mocks.refreshed = true;
  await screen.rerender(reviewTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Unsent review note");
});

// Two short pages of a source and a test file each; the next page loads only through the file tree.
async function renderShortPages(stack: AsyncDisposableStack) {
  const { tab } = setup({ paged: true });
  mocks.shortPages = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  stack.defer(() => {
    window.localStorage.removeItem("t3code.diffHideTestFiles");
    window.localStorage.removeItem("t3code.pullRequestFileTreeOpen");
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  });
  stack.use(
    stubGlobal(
      "IntersectionObserver",
      class extends IntersectionObserver {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          super(options?.rootMargin === "240px" ? () => {} : callback, options);
        }
      },
    ),
  );
  const container = document.createElement("div");
  container.className = "h-[1000px] w-[900px]";
  const screen = stack.use(await render(tab(0), { container }));
  const loadNextPage = async () => {
    await screen.getByRole("button", { name: "Show file tree", exact: true }).click();
    const loadMore = screen.getByRole("button", { name: "Load more files", exact: true });
    await loadMore.click();
    await expect.element(loadMore).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Hide file tree", exact: true }).click();
  };
  // The later page sits at the bottom of the list, which grows as expanded files render.
  const diffToggle = async (path: string) => {
    const scroller = container.querySelector(".diff-render-surface")!;
    const header = await vi.waitFor(() => {
      scroller.scrollTop = scroller.scrollHeight;
      return screen.getByText(path, { exact: true }).element();
    });
    const { host } = header.getRootNode() as ShadowRoot;
    return page.elementLocator(host).getByRole("button", { name: /^(Expand|Collapse) diff$/ });
  };
  const filter = screen.getByRole("button", { name: "Hide test files" });
  return { screen, loadNextPage, diffToggle, filter, tab };
}

it("keeps a later test file folded by hand through a refresh and bulk toggles while hidden", async () => {
  await using stack = new AsyncDisposableStack();
  const { screen, loadNextPage, diffToggle, filter, tab } = await renderShortPages(stack);
  await loadNextPage();
  const lateTest = await diffToggle("late.test.ts");
  await lateTest.click();
  await expect.element(lateTest).toHaveAttribute("aria-expanded", "false");
  await filter.click();

  // A refresh drops the loaded later page, so the bulk toggles below run without it.
  await screen.rerender(tab(1));
  await expect.element(screen.getByText("1 test file hidden", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Collapse all files", exact: true }).click();
  await screen.getByRole("button", { name: "Expand all files", exact: true }).click();
  await loadNextPage();
  await filter.click();

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(await diffToggle("late.test.ts")).toHaveAttribute("aria-expanded", "false");
});

it("never requests the diff of a selected commit the pull request no longer has", async () => {
  setup({ paged: false });
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  // The timeline can open a commit that a force-push removed from the pull request.
  await using screen = await render(
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      detail={{
        ...detail,
        commits: [
          {
            oid: "kept",
            messageHeadline: "Kept commit",
            committedDate: "2026-09-01T00:00:00Z",
          },
        ],
      }}
      selectedCommitOid="gone"
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
    />,
    { container },
  );

  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: All commits" }))
    .toBeVisible();
  expect(mocks.diffCommits).not.toContain("gone");
});

// Side by side

const COLLAPSE_UNCHANGED_KEY = "t3code.sbsDiff.collapseUnchanged";
const FILE_TREE_KEY = "t3code.pullRequestFileTreeOpen";

function withSettings(overrides: Partial<ClientSettings>): Disposable {
  const previous = getClientSettings();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, ...overrides });
  return { [Symbol.dispose]: () => __setClientSettingsForTests(previous) };
}

function withStorage(items: Readonly<Record<string, string>>): Disposable {
  for (const [key, value] of Object.entries(items)) localStorage.setItem(key, value);
  return {
    [Symbol.dispose]: () => {
      for (const key of Object.keys(items)) localStorage.removeItem(key);
    },
  };
}

function withPendingComments(comments: ReadonlyArray<{ position: unknown; body: string }>) {
  const key = pullRequestReviewKey(detail);
  usePullRequestReviewStore.setState({
    drafts: {
      [key]: comments.map((comment, index) => ({
        id: `pending-${index}`,
        path: "a.ts",
        ...comment,
      })) as never,
    },
  });
  return { [Symbol.dispose]: () => usePullRequestReviewStore.getState().clear(key) };
}

function areaOf(width: number) {
  const container = document.createElement("div");
  container.style.cssText = `display:flex;flex-direction:column;height:700px;width:${width}px`;
  return container;
}

const sbsTab = ({
  shown = detail,
  selectedCommitOid = null,
  revealRequest = null,
}: {
  readonly shown?: PullRequestDetailView;
  readonly selectedCommitOid?: string | null;
  readonly revealRequest?: { readonly path: string; readonly nonce: number } | null;
} = {}) => (
  <PullRequestCodeTab
    scrollerRef={() => {}}
    environmentId={EnvironmentId.make("environment")}
    reference={shown}
    detail={shown}
    selectedCommitOid={selectedCommitOid}
    onSelectedCommitChange={() => {}}
    onRefresh={() => {}}
    revealRequest={revealRequest}
  />
);

const query = (screen: Screen, selector: string) =>
  screen.container.querySelector<HTMLElement>(selector);
const titleOf = (screen: Screen) => query(screen, "[data-sbs-file-title]")?.textContent;
const sbsRow = (screen: Screen, side: "additions" | "deletions", line: number) =>
  Array.from(
    screen.container.querySelectorAll<HTMLElement>(
      `[data-sbs-scroller="${side}"] .sbs-row[data-sbs-index]`,
    ),
  ).find((row) => row.querySelector(".sbs-gutter")?.textContent === String(line));
const gutterOf = (screen: Screen, side: "additions" | "deletions", line: number) =>
  sbsRow(screen, side, line)!.querySelector<HTMLElement>(".sbs-gutter")!;
const markers = (screen: Screen) =>
  Array.from(screen.container.querySelectorAll("button[data-sbs-annotation]")).map((marker) =>
    marker.getAttribute("data-sbs-annotation"),
  );
const markerOf = (screen: Screen, id: string) =>
  query(screen, `button[data-sbs-annotation="${id}"]`);

const threadOf = (
  id: string,
  side: PullRequestReviewThread["side"],
  line: number,
  body: string,
): PullRequestReviewThread => ({
  id,
  path: "a.ts",
  line,
  side,
  isResolved: false,
  isOutdated: false,
  comments: [
    {
      id: `${id}-comment`,
      author: { login: "reviewer", name: null, avatarUrl: null },
      body,
      createdAt: "2026-09-01T00:00:00Z",
      url: null,
    },
  ],
});

const commentingDetail: PullRequestDetailView = {
  ...detail,
  capabilities: {
    ...detail.capabilities,
    review: { ...detail.capabilities.review, inlineComment: true },
  },
  viewerPermissions: { ...detail.viewerPermissions, comment: true },
  reviewThreads: [
    threadOf("thread-new", "right", 3, "Thread on the new side"),
    threadOf("thread-old", "left", 1, "Thread on the old side"),
  ],
};

it("shows the first file side by side when the setting is on and the area is wide", async () => {
  setup({ paged: true, sbsPages: "first" });
  using _settings = withSettings({ diffSideBySide: true });
  await using screen = await render(sbsTab(), { container: areaOf(1000) });

  await vi.waitFor(() => expect(titleOf(screen)).toBe("early-0.ts"));
  await vi.waitFor(() => expect(sbsRow(screen, "additions", 1)?.textContent).toContain("after()"));
  expect(sbsRow(screen, "deletions", 1)?.textContent).toContain("before()");
  expect(query(screen, ".diff-render-surface")).toBeNull();
  await expect
    .element(screen.getByText("Side by side needs a wider panel."))
    .not.toBeInTheDocument();
});

it("reads the shown file once while the tab renders again", async () => {
  setup({ paged: true, sbsPages: "first" });
  using _settings = withSettings({ diffSideBySide: true });
  await using screen = await render(sbsTab(), { container: areaOf(1000) });
  await vi.waitFor(() => expect(sbsRow(screen, "additions", 1)?.textContent).toContain("after()"));

  await screen.rerender(sbsTab());
  await screen.rerender(sbsTab());

  expect(mocks.fileContents).toHaveBeenCalledOnce();
});

it("keeps the stacked view when the setting is off", async () => {
  setup({ paged: false });
  using _settings = withSettings({ diffSideBySide: false });
  await using screen = await render(sbsTab(), { container: areaOf(1000) });

  await vi.waitFor(() => expect(query(screen, ".diff-render-surface")).not.toBeNull());
  expect(query(screen, "[data-sbs-view]")).toBeNull();
});

it("names the file in plain text, with no button to open it", async () => {
  setup({ paged: false });
  using _settings = withSettings({ diffSideBySide: true });
  await using screen = await render(sbsTab(), { container: areaOf(1000) });

  await vi.waitFor(() => expect(titleOf(screen)).toBe("a.ts"));
  expect(query(screen, "[data-sbs-file-title]")?.tagName).toBe("SPAN");
  await expect.element(screen.getByRole("button", { name: "a.ts" })).not.toBeInTheDocument();
});

const LAYOUT_CHOICES = [
  {
    from: { diffSideBySide: true, diffLayout: "split" },
    pick: "Stacked diff view",
    writes: { diffLayout: "stacked", diffSideBySide: false },
  },
  {
    from: { diffSideBySide: true, diffLayout: "stacked" },
    pick: "Split diff view",
    writes: { diffLayout: "split", diffSideBySide: false },
  },
  {
    from: { diffSideBySide: false, diffLayout: "split" },
    pick: "Side-by-side diff view",
    writes: { diffSideBySide: true },
  },
] as const;

it.each(LAYOUT_CHOICES)("the layout toggles write $writes for $pick", async (choice) => {
  setup({ paged: false });
  using _settings = withSettings(choice.from);
  await using screen = await render(sbsTab(), { container: areaOf(1000) });
  const pressed = choice.from.diffSideBySide ? "Side-by-side diff view" : "Split diff view";
  for (const name of ["Stacked diff view", "Split diff view", "Side-by-side diff view"]) {
    await expect
      .element(screen.getByRole("button", { name }))
      .toHaveAttribute("aria-pressed", name === pressed ? "true" : "false");
  }

  await screen.getByRole("button", { name: choice.pick }).click();

  expect(mocks.updateClientSettings.mock.calls).toEqual([[choice.writes]]);
});

const MENU_CHOICES = [
  {
    from: { diffSideBySide: false, diffLayout: "stacked" },
    pick: "Split",
    writes: { diffLayout: "split", diffSideBySide: false },
  },
  {
    from: { diffSideBySide: false, diffLayout: "split" },
    pick: "Side by side",
    writes: { diffSideBySide: true },
  },
  {
    from: { diffSideBySide: true, diffLayout: "split" },
    pick: "Stacked",
    writes: { diffLayout: "stacked", diffSideBySide: false },
  },
] as const;

it.each(MENU_CHOICES)("the narrow menu writes $writes for $pick", async (choice) => {
  setup({ paged: false });
  using _settings = withSettings(choice.from);
  await using screen = await render(sbsTab(), { container: areaOf(480) });
  await screen.getByRole("button", { name: "Diff options" }).click();
  const checked = choice.from.diffSideBySide
    ? "Side by side"
    : choice.from.diffLayout === "split"
      ? "Split"
      : "Stacked";
  for (const name of ["Stacked", "Split", "Side by side"]) {
    await expect
      .element(page.getByRole("menuitemradio", { name, exact: true }))
      .toHaveAttribute("aria-checked", name === checked ? "true" : "false");
  }

  await page.getByRole("menuitemradio", { name: choice.pick, exact: true }).click();

  expect(mocks.updateClientSettings.mock.calls).toEqual([[choice.writes]]);
});

it("falls back to the stacked view with a note when the area is narrower than the panes need", async () => {
  setup({ paged: false });
  using _settings = withSettings({ diffSideBySide: true });
  await using screen = await render(sbsTab(), { container: areaOf(480) });

  await expect.element(screen.getByText("Side by side needs a wider panel.")).toBeVisible();
  await vi.waitFor(() => expect(query(screen, ".diff-render-surface")).not.toBeNull());
  expect(query(screen, "[data-sbs-view]")).toBeNull();
  // The setting stays on, so the menu still shows it and brings back the wrap toggle.
  await screen.getByRole("button", { name: "Diff options" }).click();
  await expect
    .element(page.getByRole("menuitemradio", { name: "Side by side", exact: true }))
    .toHaveAttribute("aria-checked", "true");
  await expect.element(page.getByRole("menuitemcheckbox", { name: "Wrap lines" })).toBeVisible();
});

it("hides the wrap toggle and collapse-all in side by side, and shows them stacked", async () => {
  setup({ paged: false });
  const wrap = /diff line wrapping/;
  const collapse = /^(Collapse|Expand) all files$/;
  {
    using _settings = withSettings({ diffSideBySide: false });
    await using screen = await render(sbsTab(), { container: areaOf(1000) });
    await expect.element(screen.getByRole("button", { name: wrap })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: collapse })).toBeVisible();
  }
  using _settings = withSettings({ diffSideBySide: true });
  await using screen = await render(sbsTab(), { container: areaOf(1000) });
  await vi.waitFor(() => expect(query(screen, "[data-sbs-view]")).not.toBeNull());
  await expect.element(screen.getByRole("button", { name: wrap })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: collapse })).not.toBeInTheDocument();
});

it("marks review threads and pending comments on their side and line, and opens them in the card", async () => {
  setup({ paged: false });
  using _settings = withSettings({ diffSideBySide: true });
  using _comments = withPendingComments([
    { position: { kind: "added", newLine: 1 }, body: "Pending note" },
  ]);
  await using screen = await render(sbsTab({ shown: commentingDetail }), {
    container: areaOf(1000),
  });

  await vi.waitFor(() =>
    expect(markers(screen).toSorted()).toEqual(["additions:1", "additions:3", "deletions:1"]),
  );
  const inPane = (side: string, id: string) =>
    query(screen, `[data-sbs-scroller="${side}"] button[data-sbs-annotation="${id}"]`);
  expect(inPane("additions", "additions:3")).not.toBeNull();
  expect(inPane("additions", "additions:1")).not.toBeNull();
  expect(inPane("deletions", "deletions:1")).not.toBeNull();

  markerOf(screen, "additions:3")!.click();
  await expect.element(screen.getByText("Thread on the new side")).toBeVisible();
  expect(
    query(screen, "[data-sbs-annotation-card]")?.getAttribute("data-sbs-annotation-card"),
  ).toBe("additions:3");
  markerOf(screen, "deletions:1")!.click();
  await expect.element(screen.getByText("Thread on the old side")).toBeVisible();
  await expect.element(screen.getByText("Thread on the new side")).not.toBeInTheDocument();
  markerOf(screen, "additions:1")!.click();
  await expect.element(screen.getByText("Pending note")).toBeVisible();
});

it("starts a comment from lines picked in the gutter, with its box open in the card", async () => {
  setup({ paged: false });
  using _settings = withSettings({ diffSideBySide: true });
  using _storage = withStorage({ [COLLAPSE_UNCHANGED_KEY]: "false" });
  await using screen = await render(sbsTab({ shown: commentingDetail }), {
    container: areaOf(1000),
  });
  await vi.waitFor(() => expect(sbsRow(screen, "additions", 5)).toBeDefined());

  await userEvent.click(gutterOf(screen, "additions", 2));

  await expect
    .element(screen.getByRole("textbox", { name: "Comment on lines a.ts:2" }))
    .toBeVisible();
  expect(
    query(screen, "[data-sbs-annotation-card]")?.getAttribute("data-sbs-annotation-card"),
  ).toBe("additions:2");
});

it("keeps a comment's words while side by side steps to another file and back", async () => {
  setup({ paged: true, sbsPages: "first" });
  using _settings = withSettings({ diffSideBySide: true });
  using _storage = withStorage({ [COLLAPSE_UNCHANGED_KEY]: "false" });
  await using screen = await render(sbsTab({ shown: commentingDetail }), {
    container: areaOf(1000),
  });
  await vi.waitFor(() => expect(sbsRow(screen, "additions", 5)).toBeDefined());
  await userEvent.click(gutterOf(screen, "additions", 2));
  const box = screen.getByRole("textbox", { name: "Comment on lines early-0.ts:2" });
  await userEvent.type(box, "Half a thought");

  await userEvent.click(screen.getByRole("button", { name: "Next file" }));
  await vi.waitFor(() => expect(titleOf(screen)).not.toBe("early-0.ts"));
  await userEvent.click(screen.getByRole("button", { name: "Previous file" }));

  await expect.element(box).toHaveValue("Half a thought");
});

it("starts no comment from a line outside the changed hunks", async () => {
  setup({ paged: false });
  using _settings = withSettings({ diffSideBySide: true });
  using _storage = withStorage({ [COLLAPSE_UNCHANGED_KEY]: "false" });
  await using screen = await render(sbsTab({ shown: commentingDetail }), {
    container: areaOf(1000),
  });
  await vi.waitFor(() => expect(sbsRow(screen, "additions", 8)).toBeDefined());

  await userEvent.click(gutterOf(screen, "additions", 8));

  // Only the two review threads are marked.
  expect(markers(screen).toSorted()).toEqual(["additions:3", "deletions:1"]);
  expect(query(screen, "[data-sbs-annotation-card]")).toBeNull();
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
});

it("starts no comment from selected text", async () => {
  setup({ paged: false });
  using _settings = withSettings({ diffSideBySide: true });
  await using screen = await render(sbsTab({ shown: commentingDetail }), {
    container: areaOf(1000),
  });
  await vi.waitFor(() => expect(sbsRow(screen, "additions", 2)).toBeDefined());

  const code = sbsRow(screen, "additions", 2)!.querySelector<HTMLElement>(".sbs-code")!;
  const text = document.createTreeWalker(code, NodeFilter.SHOW_TEXT).nextNode()!;
  window.getSelection()!.setBaseAndExtent(text, 0, text, 3);
  query(screen, ".sbs-diff")!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));

  expect(window.getSelection()?.toString()).toBe("one");
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
  expect(markerOf(screen, "additions:2")).toBeNull();
});

it("starts no comment when a commit is selected", async () => {
  setup({ paged: false });
  using _settings = withSettings({ diffSideBySide: true });
  using _storage = withStorage({ [COLLAPSE_UNCHANGED_KEY]: "false" });
  const commitDetail: PullRequestDetailView = {
    ...commentingDetail,
    commits: [
      { oid: "kept", messageHeadline: "Kept commit", committedDate: "2026-09-01T00:00:00Z" },
    ],
  };
  await using screen = await render(sbsTab({ shown: commitDetail, selectedCommitOid: "kept" }), {
    container: areaOf(1000),
  });
  await vi.waitFor(() => expect(sbsRow(screen, "additions", 2)).toBeDefined());

  await userEvent.click(gutterOf(screen, "additions", 2));

  expect(markerOf(screen, "additions:2")).toBeNull();
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
});

it("selects the file a click in the file tree names, and pages forward from the last one loaded", async () => {
  setup({ paged: true, sbsPages: "first" });
  using _settings = withSettings({ diffSideBySide: true });
  using _storage = withStorage({ [FILE_TREE_KEY]: "true" });
  await using screen = await render(sbsTab(), { container: areaOf(1200) });
  await vi.waitFor(() => expect(titleOf(screen)).toBe("early-0.ts"));
  const pick = (path: string) => screen.getByRole("button", { name: `tree:${path}` });
  expect(
    screen.getByLabelText("File explorer").element().getBoundingClientRect().right,
  ).toBeLessThanOrEqual(query(screen, "[data-sbs-scroller]")!.getBoundingClientRect().left);

  (pick("early-5.ts").element() as HTMLElement).click();
  await vi.waitFor(() => expect(titleOf(screen)).toBe("early-5.ts"));
  (pick("early-38.ts").element() as HTMLElement).click();
  await vi.waitFor(() => expect(titleOf(screen)).toBe("early-38.ts"));
  await expect.element(pick("late.ts")).not.toBeInTheDocument();
  expect(mocks.diffCursors).not.toContain("page-2");

  // Files are listed by path, so early-9.ts is the last loaded.
  (pick("early-9.ts").element() as HTMLElement).click();

  await expect.element(pick("late.ts")).toBeInTheDocument();
  expect(mocks.diffCursors).toContain("page-2");
});

it("pages forward in side by side when the one file shown is the last loaded, with the tree closed", async () => {
  setup({ paged: true, sbsPages: "lone" });
  using _settings = withSettings({ diffSideBySide: true });
  await using screen = await render(sbsTab(), { container: areaOf(1000) });
  await vi.waitFor(() => expect(titleOf(screen)).toBe("alone.ts"));

  await expect.element(screen.getByRole("button", { name: "Next file" })).toBeEnabled();
  expect(mocks.diffCursors).toContain("page-2");
  await userEvent.click(screen.getByRole("button", { name: "Next file" }));
  await vi.waitFor(() => expect(titleOf(screen)).toBe("late.ts"));
});

it("selects the file a reveal request names, paging forward to one not loaded yet", async () => {
  setup({ paged: true, sbsPages: "first" });
  using _settings = withSettings({ diffSideBySide: true });
  await using screen = await render(sbsTab(), { container: areaOf(1000) });
  await vi.waitFor(() => expect(titleOf(screen)).toBe("early-0.ts"));

  await screen.rerender(sbsTab({ revealRequest: { path: "early-7.ts", nonce: 1 } }));
  await vi.waitFor(() => expect(titleOf(screen)).toBe("early-7.ts"));

  await screen.rerender(sbsTab({ revealRequest: { path: "late.ts", nonce: 2 } }));
  await vi.waitFor(() => expect(titleOf(screen)).toBe("late.ts"));
});

it("keeps the wrap item out of the menu in side by side", async () => {
  setup({ paged: false });
  using _settings = withSettings({ diffSideBySide: true });
  // Just wide enough for the panes, and still narrow enough that the toolbar folds into its menu.
  await using screen = await render(sbsTab(), { container: areaOf(530) });
  await vi.waitFor(() => expect(query(screen, "[data-sbs-view]")).not.toBeNull());

  await screen.getByRole("button", { name: "Diff options" }).click();

  await expect
    .element(page.getByRole("menuitemradio", { name: "Side by side", exact: true }))
    .toHaveAttribute("aria-checked", "true");
  await expect
    .element(page.getByRole("menuitemcheckbox", { name: "Wrap lines" }))
    .not.toBeInTheDocument();
});

it("answers a commit's diff link only once that commit's diff is shown", async () => {
  setup({ paged: false });
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  const oid = "c".repeat(40);
  const withCommit = {
    ...detail,
    commits: [{ oid, messageHeadline: "Linked commit", committedDate: "2026-09-01T00:00:00Z" }],
  };
  const url = `${detail.url}/commits/${oid}#diff-${bytesToHex(sha256(new TextEncoder().encode("a.ts")))}R2`;
  const settled = vi.fn();
  const scoped = (selectedCommitOid: string | null, revealUrl?: string) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      detail={withCommit}
      selectedCommitOid={selectedCommitOid}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      revealUrl={revealUrl}
      onRevealSettled={settled}
    />
  );
  await using screen = await render(scoped(null), { container });
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();

  // The panel selects the link's commit after this tab has already seen the link.
  await screen.rerender(scoped(null, url));
  expect(settled).not.toHaveBeenCalled();
  await screen.rerender(scoped(oid, url));
  await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
});

it("hides a resolved conversation behind avatars on its line until they are clicked", async () => {
  const { environmentId } = setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  const comment = {
    author: { login: "reviewer", name: null, avatarUrl: null },
    body: "Rename this.",
    createdAt: "2026-09-01T00:00:00Z",
    url: null,
  };
  const withThread = (isResolved: boolean, oldSideToo = false) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={detail}
      detail={{
        ...detail,
        capabilities: {
          ...detail.capabilities,
          review: { ...detail.capabilities.review, reply: true },
        },
        viewerPermissions: { ...detail.viewerPermissions, comment: true },
        reviewThreads: [
          {
            id: "thread",
            path: "a.ts",
            line: 3,
            side: "right",
            isResolved,
            isOutdated: false,
            comments: [{ id: "comment", ...comment }],
          },
          ...(oldSideToo
            ? [
                {
                  id: "old-side",
                  path: "a.ts",
                  line: 3,
                  side: "left" as const,
                  isResolved: true,
                  isOutdated: false,
                  comments: [{ id: "old-side-comment", ...comment }],
                },
              ]
            : []),
        ],
      }}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
    />
  );
  await using screen = await render(withThread(true), { container });
  const marker = screen.getByRole("button", { name: "Resolved conversation", exact: true });
  const card = (state: string) => screen.getByRole("button", { name: `${state} · 1 comment` });
  const reply = () => screen.getByRole("textbox", { name: "Reply to this conversation" });

  await expect.element(marker).toHaveAttribute("aria-expanded", "false");
  await expect.element(card("Resolved")).not.toBeInTheDocument();

  await marker.click();
  await expect.element(marker).toHaveAttribute("aria-expanded", "true");
  await expect.element(card("Resolved")).toHaveAttribute("aria-expanded", "true");
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("Unsent");

  // Hidden conversations stay mounted, so the unsent reply is still there.
  await marker.click();
  await expect.element(card("Resolved")).not.toBeInTheDocument();
  await marker.click();
  await expect.element(reply()).toHaveValue("Unsent");
  await marker.click();

  // Seen open and then resolved, it stays until the avatars are clicked.
  await screen.rerender(withThread(false));
  await expect.element(card("Open")).toBeVisible();
  await screen.rerender(withThread(true));
  await expect.element(card("Resolved")).toBeVisible();

  // Stacked view draws a context row once, so both sides' conversations share the avatars.
  await screen.rerender(withThread(true, true));
  await expect
    .element(screen.getByRole("button", { name: "2 resolved conversations" }))
    .toBeVisible();
});

// An agent's push re-keys every file, which remounts the conversations drawn on their lines.
it("keeps an unsent reply to a review conversation when a background refresh changes the diff", async () => {
  const { environmentId } = setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const reviewable: PullRequestDetailView = {
    ...detail,
    reviewThreads: [
      {
        id: "thread-1",
        path: "early-0.ts",
        line: 1,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: "comment-1",
            author: { login: "reviewer", name: null, avatarUrl: null },
            body: "Please rename this.",
            createdAt: "2026-09-01T00:00:00Z",
            url: null,
          },
        ],
      },
    ],
    capabilities: {
      ...detail.capabilities,
      review: { ...detail.capabilities.review, reply: true },
    },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
  };
  const reviewTab = (backgroundRefreshToken: number) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={reviewable}
      detail={reviewable}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      backgroundRefreshToken={backgroundRefreshToken}
    />
  );
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(reviewTab(0), { container });
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  const input = () => screen.getByRole("textbox", { name: "Reply to this conversation" });
  await input().fill("Unsent reply");

  mocks.refreshed = true;
  await screen.rerender(reviewTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Unsent reply");

  // A reply the user cancelled stays closed through the next refresh.
  await screen.getByRole("button", { name: "Cancel", exact: true }).click();
  mocks.refreshed = false;
  await screen.rerender(reviewTab(2));
  await expect.element(screen.getByText("3 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
  await expect.element(input()).not.toBeInTheDocument();
});

it("keeps an unsaved edit to a review comment when a background refresh changes the diff", async () => {
  const { environmentId } = setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const reviewable: PullRequestDetailView = {
    ...detail,
    reviewThreads: [
      {
        id: "thread-1",
        path: "early-0.ts",
        line: 1,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: "comment-1",
            author: { login: "reviewer", name: null, avatarUrl: null },
            body: "Please rename this.",
            createdAt: "2026-09-01T00:00:00Z",
            url: null,
            canEdit: true,
          },
        ],
      },
    ],
    capabilities: {
      ...detail.capabilities,
      edit: { changeRequest: false, comment: true },
    },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
  };
  const reviewTab = (backgroundRefreshToken: number) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={reviewable}
      detail={reviewable}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      backgroundRefreshToken={backgroundRefreshToken}
    />
  );
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(reviewTab(0), { container });
  await screen.getByRole("button", { name: "Edit comment", exact: true }).click();
  const input = () => screen.getByRole("textbox", { name: "Edit comment" });
  await input().fill("Please rename this to total.");

  mocks.refreshed = true;
  await screen.rerender(reviewTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Please rename this to total.");
});

it("keeps an expanded file expanded when remounted, as after a thread switch", async () => {
  const { tab } = setup({ paged: false });
  {
    const container = document.createElement("div");
    container.className = "flex h-[700px] w-[900px]";
    await using screen = await render(tab(0), { container });
    const expand = screen.getByRole("button", { name: "Expand diff", exact: true });
    await expect.element(expand).toHaveAttribute("aria-expanded", "false");
    await expand.click();
    await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  }

  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Collapse diff", exact: true }))
    .toHaveAttribute("aria-expanded", "true");
});

it("comes back at the diff scroll position it left when remounted", async () => {
  const { tab } = setup({ paged: true });
  const surface = () => document.querySelector<HTMLElement>(".diff-render-surface")!;
  {
    await using screen = await render(tab(0), { container: pagedContainer() });
    await expect.element(screen.getByText("early-0.ts", { exact: true })).toBeVisible();
    surface().scrollTop = 600;
    surface().dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(surface().scrollTop).toBe(600));
  }

  await using screen = await render(tab(0), { container: pagedContainer() });
  await expect.element(screen.getByText(/\.ts$/).first()).toBeInTheDocument();
  await vi.waitFor(() => expect(surface().scrollTop).toBe(600));
});

it("refreshes inline review pagination when comment count or cursor changes", async () => {
  const { tab } = setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _prefs = { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  const thread = (commentCount: number, nextCommentsCursor?: string) => [
    {
      id: "thread",
      path: "a.ts",
      line: 3,
      side: "right" as const,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          id: "c1",
          author: { login: "r", name: null, avatarUrl: null },
          body: "Hi",
          createdAt: "2026-09-01T00:00:00Z",
          url: null,
        },
      ],
      commentCount,
      ...(nextCommentsCursor ? { nextCommentsCursor } : {}),
    },
  ];
  await using screen = await render(tab(0, null, undefined, undefined, thread(1)), { container });
  await expect.element(screen.getByRole("button", { name: "Open · 1 comment" })).toBeVisible();
  await screen.rerender(tab(0, null, undefined, undefined, thread(2)));
  await expect.element(screen.getByRole("button", { name: "Open · 2 comments" })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Load more comments", exact: true }))
    .not.toBeInTheDocument();
  await screen.rerender(tab(0, null, undefined, undefined, thread(2, "page-2")));
  await expect
    .element(screen.getByRole("button", { name: "Load more comments", exact: true }))
    .toBeVisible();
});
