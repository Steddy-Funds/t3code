import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  ComputeAdapterId,
  type ComputeBindingStatus,
  ComputeTargetId,
  ComputeWorkspaceId,
  AuthSourceControlWriteScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type AuthSessionState,
  type ScopedThreadRef,
  ThreadIssueLink,
  type ThreadPullRequestLink,
  type VcsRef,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const decodeIssueLink = Schema.decodeUnknownSync(ThreadIssueLink);
const SCRATCH_ROOT = "/home/user/.t3/scratch";

const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  pullRequests: [] as unknown[],
  issues: [] as unknown[],
  configLoaded: true,
  configAtom: null as unknown,
  hasServerThread: true,
  compute: null as ComputeBindingStatus | null,
  statusAtom: null as unknown,
  refsAtom: null as unknown,
}));

// The read of t3.json is a cache: a re-read is the only way to see what is on disk now.
const t3File = vi.hoisted(() => ({
  disk: "",
  cached: "",
  listeners: new Set<() => void>(),
}));

vi.mock(import("~/components/files/projectFilesQueryState"), async (importOriginal) => {
  const actual = await importOriginal();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useProjectFileQuery: ((_environmentId: unknown, _cwd: string, relativePath: string | null) => {
      const contents = useSyncExternalStore(
        (listener) => {
          t3File.listeners.add(listener);
          return () => t3File.listeners.delete(listener);
        },
        () => t3File.cached,
      );
      const refresh = () => {
        t3File.cached = t3File.disk;
        for (const listener of t3File.listeners) listener();
      };
      const data =
        relativePath === "t3.json" && contents !== ""
          ? { relativePath, contents, byteLength: contents.length, truncated: false }
          : null;
      return {
        data,
        error: null,
        isPending: false,
        readError: null,
        isNotFile: false,
        isFile: data !== null,
        refresh,
      };
    }) as never,
  };
});

vi.mock(import("~/state/compute"), async (importOriginal) => {
  const enabled = Atom.make(true);
  return {
    ...(await importOriginal()),
    useThreadCompute: (ref) => (ref ? state.compute : null),
    useOpenThreadSandboxed: (ref) => !!(ref && state.compute?.binding),
    computeSwitchAtom: () => enabled,
  };
});
vi.mock(import("~/state/entities"), async (importOriginal) => {
  const threadShell = (ref: unknown) =>
    ref === null || !state.hasServerThread
      ? null
      : {
          id: "thread",
          source: { tags: [] },
          environmentId: "environment",
          projectId: "project",
          worktreePath: state.folder,
          branch: null,
          runtime: null,
          pullRequests: state.pullRequests,
          issues: state.issues,
        };
  return {
    ...(await importOriginal()),
    useProject: ((ref: unknown) =>
      ref === null
        ? null
        : {
            id: "project",
            environmentId: "environment",
            title: state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain",
            workspaceRoot: state.workspaceRoot,
            scripts: [],
          }) as never,
    useProjects: (() => []) as never,
    useQuietThreadShell: threadShell as never,
    readThreadShell: threadShell as never,
    useThreadIssueLinks: (() => state.issues) as never,
    useServerConfigs: (() =>
      new Map(
        state.configLoaded
          ? [
              [
                EnvironmentId.make("environment"),
                {
                  scratchWorkspaceRoot: SCRATCH_ROOT,
                  environment: { capabilities: { pullRequests: true } },
                },
              ],
            ]
          : [],
      )) as never,
  };
});
vi.mock(import("~/state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => state.configAtom) as never,
    },
  };
});
vi.mock(import("~/state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  const session = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthSourceControlWriteScope],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
    } as const satisfies AuthSessionState),
  );
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => session) as never,
    },
  };
});
// Neither folder is a repository by default, which is what the server reports for both.
vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const notARepo = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      status: (() => state.statusAtom ?? notARepo) as never,
      listRefs: (() => state.refsAtom) as never,
      refreshLocalStatusForPicker: {
        ...actual.vcsEnvironment.refreshLocalStatusForPicker,
        run: () => Effect.void,
      } as never,
      switchRef: {
        ...actual.vcsEnvironment.switchRef,
        run: (_registry: unknown, target: { input: { refName: string } }) =>
          Effect.succeed({ refName: target.input.refName }),
      } as never,
    },
  };
});

import { act, render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { SandboxBadge } from "../compute/SandboxCard";
import { useSandboxBannerItem } from "../compute/SandboxStatus";
import { useSandboxDetails } from "../compute/useSandboxDetails";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  issues?: ThreadIssueLink[];
  configLoaded?: boolean;
  hasServerThread?: boolean;
  repo?: { currentBranch: string; refs: readonly VcsRef[] };
  workingTree?: { insertions: number; deletions: number };
  draftId?: DraftId;
}) {
  state.configLoaded = input.configLoaded ?? true;
  if (state.configAtom === null) {
    state.configAtom = Atom.make<unknown>(undefined);
  }
  appAtomRegistry.set(
    state.configAtom as Atom.Writable<unknown>,
    state.configLoaded
      ? {
          scratchWorkspaceRoot: SCRATCH_ROOT,
          environment: { capabilities: { pullRequests: true } },
          settings: {},
        }
      : undefined,
  );
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.pullRequests = input.pullRequests ?? [];
  state.issues = input.issues ?? [];
  state.hasServerThread = input.hasServerThread ?? true;
  state.statusAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName: input.repo.currentBranch,
          hasWorkingTreeChanges: input.workingTree !== undefined,
          workingTree: {
            rootPath: input.workspaceRoot,
            files: [],
            insertions: input.workingTree?.insertions ?? 0,
            deletions: input.workingTree?.deletions ?? 0,
          },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          aheadOfDefaultCount: 0,
          pr: null,
        }),
      )
    : null;
  state.refsAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          refs: input.repo.refs,
          isRepo: true,
          hasPrimaryRemote: true,
          nextCursor: null,
          totalCount: input.repo.refs.length,
        }),
      )
    : null;
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => {
      if (input.draftId) useComposerDraftStore.getState().clearDraftThread(input.draftId);
      anchor.remove();
      state.compute = null;
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
}

const machines = (["This Mac", "Server"] as const).map((label, index) => ({
  environmentId: EnvironmentId.make(index === 0 ? "environment" : "other"),
  projectId: ProjectId.make("project"),
  label,
  isPrimary: index === 0,
  machine: "server" as const,
}));

function Panel({
  fixture,
  draftId,
  draftEnvMode,
  worktreePath,
  isGitRepo = false,
  offersWorkspaceModes = false,
  forceNewWorktree = false,
  onMachines = false,
  withScripts = false,
  height = placement.height,
  sandbox,
  inline = true,
}: {
  fixture: ReturnType<typeof setup>;
  draftId?: DraftId;
  /** Renders an unsent draft in this mode instead of a started thread. */
  draftEnvMode?: "local" | "worktree";
  worktreePath?: string | null;
  isGitRepo?: boolean;
  offersWorkspaceModes?: boolean;
  forceNewWorktree?: boolean;
  onMachines?: boolean;
  withScripts?: boolean;
  height?: number;
  sandbox?: ReturnType<typeof useSandboxDetails>;
  inline?: boolean;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard: noop,
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: inline ? { ...placement, height } : null,
        }}
      >
        <ThreadDetailsPanel
          anchor={fixture.anchor}
          sandboxRef={sandbox?.attach}
          revealSandbox={sandbox?.reveal ?? false}
          handle={fixture.handle}
          environmentId={threadRef.environmentId}
          threadId={threadRef.threadId}
          projectId={ProjectId.make("project")}
          {...(draftId ? { draftId } : {})}
          composerDraftTarget={draftId ?? threadRef}
          worktreePath={
            worktreePath !== undefined
              ? worktreePath
              : draftEnvMode === undefined
                ? state.folder
                : null
          }
          isServerThread={draftEnvMode === undefined}
          activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
          activeProjectScripts={withScripts ? [] : undefined}
          preferredScriptId={null}
          keybindings={[]}
          availableEditors={[]}
          showOpenInPicker={false}
          openInShortcutEnabled={false}
          gitCwd={state.folder}
          workspaceMutationId={null}
          isGitRepo={isGitRepo}
          draftPlace={undefined}
          draftAccess={undefined}
          offersWorkspaceModes={offersWorkspaceModes}
          forceNewWorktree={forceNewWorktree}
          envLocked={draftEnvMode === undefined}
          availableEnvironments={onMachines ? machines : []}
          {...(onMachines ? { onEnvironmentChange: noop } : {})}
          onEnvModeChange={noop}
          envMode={draftEnvMode ?? "local"}
          startFromOrigin={false}
          onStartFromOriginChange={noop}
          onComposerFocusRequest={noop}
          onRunProjectScript={noop}
          onAddProjectScript={scriptResult}
          onUpdateProjectScript={scriptResult}
          onDeleteProjectScript={scriptResult}
          usage={{} as never}
          taskList={null}
        />
      </ChatCanvasContext>
    </RegistryContext.Provider>
  );
}

it("updates the draft base branch instead of checking out a previous worktree when forceNewWorktree is set", async () => {
  const worktreePath = "/work/repo/.t3/worktrees/prev";
  const draftId = DraftId.make("multi-model-draft");
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: worktreePath,
    hasServerThread: false,
    repo: {
      currentBranch: "t3/previous",
      refs: [
        { name: "t3/previous", current: true, isDefault: false, worktreePath },
        { name: "feature", current: false, isDefault: false, worktreePath: null },
        { name: "main", current: false, isDefault: true, worktreePath: "/work/repo" },
      ],
    },
    draftId,
  });
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(
    scopeProjectRef(threadRef.environmentId, ProjectId.make("project")),
    draftId,
  );
  store.setDraftThreadContext(draftId, {
    branch: "t3/previous",
    worktreePath,
    envMode: "worktree",
  });

  await using _screen = await render(
    <Panel
      fixture={fixture}
      draftId={draftId}
      draftEnvMode="worktree"
      worktreePath={worktreePath}
      isGitRepo
      offersWorkspaceModes
      forceNewWorktree
    />,
  );

  const branchTrigger = page.getByRole("combobox", { name: /^Branch:/ });
  await expect.element(branchTrigger).toHaveAccessibleName("Branch: From t3/previous");
  await branchTrigger.click();
  await page.getByRole("option", { name: "feature", exact: true }).click();

  await expect.element(branchTrigger).toHaveAccessibleName("Branch: From feature");
  expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
    branch: "feature",
    worktreePath: null,
    envMode: "worktree",
  });
});

it("names the Changes row's line counts in words for screen readers", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: {
      currentBranch: "feature",
      refs: [{ name: "feature", current: true, isDefault: false, worktreePath: "/work/repo" }],
    },
    workingTree: { insertions: 84, deletions: 2 },
  });

  await using _screen = await render(<Panel fixture={fixture} isGitRepo />);

  const changes = page.getByRole("button", { name: /^Changes/ });
  await expect.element(changes).toHaveAccessibleName(/84 additions, 2 deletions/);
});

it("lists a linked issue when the project root is not a repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    issues: [
      decodeIssueLink({
        tracker: "jira",
        host: "example.atlassian.net",
        scope: "PROJ",
        key: "PROJ-7",
        projectId: "project",
        url: "https://example.atlassian.net/browse/PROJ-7",
        source: "agent",
        linkedAt: "2026-12-10T00:00:00.000Z",
        displayKey: "PROJ-7",
        title: "Linked from a plain folder",
      }),
    ],
  });

  await using _screen = await render(<Panel fixture={fixture} />);

  await expect
    .element(page.getByRole("link", { name: "Issue PROJ-7: Linked from a plain folder" }))
    .toBeInTheDocument();
});

const switching = {
  threadId: threadRef.threadId,
  binding: null,
  revision: 1,
  switching: { clientRequestId: "switch", to: "sandbox", requestedAtMs: 10 },
} as const satisfies ComputeBindingStatus;

const bound = {
  threadId: threadRef.threadId,
  revision: 1,
  binding: {
    ...threadRef,
    revision: 1,
    state: "bound",
    target: { targetId: ComputeTargetId.make("worker"), generation: 1 },
    provider: "sbx",
    workspaceId: ComputeWorkspaceId.make("workspace"),
    roots: ["/work/repo"],
    policyRevision: 1,
    snapshotDigest: null,
    skillDigest: null,
  },
} as const satisfies ComputeBindingStatus;

function SandboxWindow({
  fixture,
  embedded = false,
  sending = false,
  inline = true,
  height,
}: {
  fixture: ReturnType<typeof setup>;
  embedded?: boolean;
  sending?: boolean;
  inline?: boolean;
  height?: number;
}) {
  const mode = inline ? "inline" : "popover";
  const open = useRightPanelStore((s) =>
    selectThreadPanelOpen(s.threadPanelVisibilityByThreadKey, threadRef, mode),
  );
  const sandbox = useSandboxDetails(threadRef.threadId, open, () =>
    useRightPanelStore.getState().setThreadPanelOpen(threadRef, mode, true),
  );
  const banner = useSandboxBannerItem(sandbox.visible ? null : threadRef, { embedded, sending });
  return (
    <>
      {embedded ? null : (
        <>
          <SandboxBadge
            threadRef={threadRef}
            onOpen={sandbox.open}
            detailsVisible={sandbox.visible}
          />
          <Panel
            fixture={fixture}
            sandbox={sandbox}
            height={height ?? placement.height}
            inline={inline}
          />
        </>
      )}
      <ComposerBannerStack items={banner ? [banner] : []} />
    </>
  );
}

it.each([true, false])(
  "opens a hidden sandbox for one visit, preserving the preference (inline %s)",
  async (inline) => {
    using fixture = setup({ workspaceRoot: "/work/repo", folder: "/work/repo" });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      threadDetailsItems: { sandbox: false },
    });
    state.compute = switching;
    const mode = inline ? "inline" : "popover";
    const setOpen = (open: boolean) =>
      act(() => useRightPanelStore.getState().setThreadPanelOpen(threadRef, mode, open));
    await setOpen(false);
    await using screen = await render(
      <SandboxWindow fixture={fixture} inline={inline} height={100} />,
    );
    const sandbox = page.getByRole("region", { name: "Sandbox" });
    const badge = screen.getByRole("button", { name: "Sandbox", exact: true });
    await expect.element(badge).toBeVisible();
    expect(badge.element().textContent).toBe("");
    expect(page.getByText(/Works in a sandbox from the next message/).query()).toBeNull();
    await badge.click();
    await expect.element(sandbox).toBeVisible();
    await expect.element(sandbox.getByRole("button", { name: "Cancel" })).toBeEnabled();
    await expect.element(sandbox).toHaveFocus();
    const section = sandbox.element();
    const viewport = section.closest("[data-slot=scroll-area-viewport]")!;
    expect(section.getBoundingClientRect().top).toBeLessThan(
      viewport.getBoundingClientRect().bottom,
    );
    await setOpen(false);
    await expect.element(sandbox).not.toBeInTheDocument();
    await setOpen(true);
    await expect.element(page.getByRole("heading", { name: "Sandbox" })).not.toBeInTheDocument();
    expect(getClientSettings().threadDetailsItems.sandbox).toBe(false);
  },
);

it.each([
  ["side chat", /Sandbox ended/],
  ["unsaved changes", /without its changes/],
  ["paid renewal", /Next sandbox: Worker.*\$1/],
  ["paid start", /Next sandbox: Worker.*\$1/],
  ["free renewal", null],
] as const)(
  "keeps the necessary notice for an automatic sandbox renewal (%s)",
  async (kind, notice) => {
    using fixture = setup({ workspaceRoot: "/work/repo", folder: "/work/repo" });
    const embedded = kind === "side chat";
    state.compute = {
      ...bound,
      connection: "stopped",
      continues: true,
      ...(kind === "unsaved changes" ? { changedSinceSave: true } : {}),
      next: {
        adapterId: ComputeAdapterId.make("worker"),
        name: "Worker",
        provider: "sbx",
        ttlSeconds: 3600,
        maxCostMicros: kind === "paid renewal" ? 1_000_000 : 0,
        ...(kind === "paid start" ? { maxStartMicros: 1_000_000 } : {}),
      },
    };
    useRightPanelStore.getState().setThreadPanelOpen(threadRef, "inline", false);
    await using screen = await render(
      <SandboxWindow fixture={fixture} embedded={embedded} height={640} />,
      { router: "/" },
    );
    const banner = () => screen.container.querySelector("[data-composer-banner-stack]");
    if (!notice) {
      expect(banner()).toBeNull();
      return;
    }
    expect(banner()?.textContent).toMatch(notice);
    if (embedded) return;
    await screen.getByRole("button", { name: "Sandbox: Ended" }).click();
    const section = page.getByRole("region", { name: "Sandbox" });
    await expect.element(section).toBeVisible();
    await expect.poll(banner).toBeNull();
    if (kind.startsWith("paid")) expect(section.element().textContent).toMatch(notice);
  },
);

it("explains a sandbox connection delay only while a message waits out of view of details", async () => {
  using fixture = setup({ workspaceRoot: "/work/repo", folder: "/work/repo" });
  state.compute = { ...bound, connection: "connecting" };
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, "inline", false);
  await using screen = await render(<SandboxWindow fixture={fixture} />, { router: "/" });
  const waiting = screen.getByText("Waiting for the sandbox");
  await expect.element(waiting).not.toBeInTheDocument();
  await screen.rerender(<SandboxWindow fixture={fixture} sending />);
  await expect.element(waiting).toBeVisible();
  await screen.getByRole("button", { name: "Sandbox: Connecting" }).click();
  await expect.element(page.getByRole("region", { name: "Sandbox" })).toBeVisible();
  await expect.element(waiting).not.toBeInTheDocument();
});

it("explains the sandbox warning on hover and focus only outside the visible section", async () => {
  using fixture = setup({ workspaceRoot: "/work/repo", folder: "/work/repo" });
  vi.setSystemTime(0);
  onTestFinished(() => void vi.useRealTimers());
  state.compute = {
    ...bound,
    connection: "ready",
    saveProblem: { reason: "merge", sinceMs: 10 },
    expiresAtMs: 120_000,
  };
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, "inline", false);
  await using screen = await render(
    <SharedTooltipProvider>
      <SandboxWindow fixture={fixture} />
    </SharedTooltipProvider>,
    { router: "/" },
  );
  const icon = screen.getByRole("button", { name: "Sandbox: Not saved" });
  const tip = page.getByText(/^Sandbox: Not saved ·/);
  await userEvent.tab();
  await expect.element(icon).toHaveFocus();
  await expect.element(tip).toBeVisible();
  expect(tip.element().textContent).toMatch(/Not saved.*unresolved conflicts.*min left/);
  await expect.element(icon).toHaveAccessibleDescription(/unresolved conflicts/);
  await userEvent.keyboard("{Escape}");
  await expect.element(tip).not.toBeInTheDocument();
  await userEvent.hover(icon);
  await expect.element(tip).toBeVisible();
  await icon.click();
  await expect.element(page.getByRole("region", { name: "Sandbox" })).toHaveFocus();
  await userEvent.unhover(icon);
  await userEvent.hover(icon);
  await expect.element(tip).not.toBeInTheDocument();
});

it("shows a switch failure above the composer only outside the visible sandbox section", async () => {
  using fixture = setup({ workspaceRoot: "/work/repo", folder: "/work/repo" });
  state.compute = {
    ...switching,
    switching: { ...switching.switching, problem: { reason: "denied", atMs: 20 } },
  };
  await using screen = await render(<SandboxWindow fixture={fixture} height={112} />);
  const alert = screen.getByRole("alert");
  await expect.element(alert.getByRole("button", { name: "Dismiss" })).toBeVisible();
  await screen.getByRole("button", { name: "Sandbox", exact: true }).click();
  const section = page.getByRole("region", { name: "Sandbox" });
  await expect.element(section.getByRole("button", { name: "Try again" })).toBeEnabled();
  await expect.element(section.getByRole("button", { name: "Dismiss" })).toBeEnabled();
  await expect.element(alert).not.toBeInTheDocument();
  const clip = section.element().closest<HTMLElement>("[data-thread-details-card]")!;
  clip.style.transform = "translateY(200vh)";
  await expect.element(alert).toBeVisible();
  clip.style.transform = "";
  await expect.element(alert).not.toBeInTheDocument();
});

it("keeps a pending switch cancellable in a side chat with no header or details", async () => {
  using fixture = setup({ workspaceRoot: "/work/repo", folder: "/work/repo" });
  state.compute = switching;
  await using screen = await render(<SandboxWindow fixture={fixture} embedded />);
  await expect.element(screen.getByText("Works in a sandbox from the next message")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
  expect(screen.container.querySelectorAll("[data-composer-banner-stack]")).toHaveLength(1);
});

it("keeps the machine picker on a draft and leaves the machine out of started thread details", async () => {
  using fixture = setup({ workspaceRoot: "/work/repo", folder: "/work/repo" });
  await using screen = await render(<Panel fixture={fixture} onMachines />);
  expect(screen.container.querySelector("[data-thread-details-block-id=environment]")).toBeNull();
  await screen.rerender(<Panel fixture={fixture} onMachines draftEnvMode="local" height={960} />);
  await expect.element(screen.getByText("This Mac")).toBeVisible();
  await screen.getByText("This Mac").click();
  await expect.element(page.getByText("Server", { exact: true })).toBeVisible();
});
