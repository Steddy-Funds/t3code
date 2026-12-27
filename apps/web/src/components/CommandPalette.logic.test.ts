import { newThreadNoProjectIndex } from "./CommandPalette.logic";
import { resolveCommandPaletteProject } from "./CommandPalette.logic";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { Thread } from "../types";
import { makeThreadFixture } from "../test-fixtures";
import {
  buildProjectActionItems,
  buildThreadActionItems,
  filterCommandPaletteGroups,
  reduceCommandPaletteUiState,
  resolveAddProjectEntry,
  createCommandPaletteSearchState,
  reduceCommandPaletteSearchState,
  escapeGoesBack,
  type CommandPaletteUiState,
} from "./CommandPalette.logic";

describe("reduceCommandPaletteUiState", () => {
  it("starts a new session when a shortcut replaces the active mode", () => {
    let state: CommandPaletteUiState = {
      open: false,
      mode: "command",
      openIntent: null,
      session: 0,
    };
    state = reduceCommandPaletteUiState(state, { _tag: "OpenNewThreadIn" });
    expect(state).toMatchObject({ open: true, openIntent: { kind: "new-thread-in" }, session: 1 });
    state = reduceCommandPaletteUiState(state, { _tag: "ToggleMode", mode: "files" });
    expect(state).toMatchObject({ mode: "files", openIntent: null, session: 2 });
    state = reduceCommandPaletteUiState(state, { _tag: "OpenAddProject" });
    expect(state).toMatchObject({
      mode: "command",
      openIntent: { kind: "add-project" },
      session: 3,
    });
  });
});

describe("resolveAddProjectEntry", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");

  it("asks for an environment when there is a choice or no connected default", () => {
    expect(
      resolveAddProjectEntry([{ environmentId: local }, { environmentId: remote }], local),
    ).toEqual({ kind: "choose-environment" });
    expect(resolveAddProjectEntry([{ environmentId: local }], null)).toEqual({
      kind: "choose-environment",
    });
  });
});

const LOCAL_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const PROJECT_ID = ProjectId.make("project-1");

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: "2026-03-01T00:00:00.000Z",
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

describe("buildThreadActionItems", () => {
  it("keeps fired titles and content below ordinary threads without a status indicator", ({
    onTestFinished,
  }) => {
    vi.setSystemTime("2026-03-02T10:10:00Z");
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const note = makeThread({ title: "Photo", id: ThreadId.make("fire") });
    const fired = {
      messageId: MessageId.make("note"),
      firedAt: "2026-03-02T10:00:00Z",
      deliveries: [],
    };
    const items = buildThreadActionItems({
      threads: [
        { ...note, source: { ...note.source, fired } },
        makeThread({ title: "Project photo picker" }),
      ],
      icon: "thread",
      firedIcon: "plane",
      renderLeadingContent: () => "unread",
      renderTrailingContent: () => "activity",
      projectByKey: new Map(),
      runThread: async () => undefined,
    });
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "photo",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
      threadMessageItems: [{ ...items[0]!, value: "message-match" }],
    });
    expect(groups.flatMap((group) => group.items.map((item) => item.icon))).toEqual([
      "thread",
      "plane",
      "plane",
    ]);
    expect(items[0]?.timestamp).toEqual("10m ago");
    expect(items[0]?.titleLeadingContent).toBeUndefined();
    expect(items[0]?.titleTrailingContent).toBeUndefined();
  });

  it("orders groups by their best match, so a strong thread is not under a weak action", () => {
    const action = (value: string, title: string) => ({
      kind: "action" as const,
      value,
      searchTerms: [title],
      title,
      icon: null,
      run: async () => undefined,
    });
    const threadSearchItems = buildThreadActionItems({
      threads: [makeThread({ title: "Upgrade to pnpm 12" })],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const labels = (query: string) =>
      filterCommandPaletteGroups({
        activeGroups: [
          { value: "actions", label: "Actions", items: [action("action:upload", "Upload file")] },
        ],
        query,
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems,
      }).map((group) => group.label);

    expect(labels("upgrade")).toEqual(["Threads"]);
    expect(labels("upl")).toEqual(["Actions"]);
    // A short query still finds a command by a keyword it equals.
    const prGroups = filterCommandPaletteGroups({
      activeGroups: [
        {
          value: "actions",
          label: "Actions",
          items: [
            {
              kind: "action",
              value: "action:open-prs",
              searchTerms: ["Open pull requests", "pr", "prs", "review"],
              title: "Open pull requests",
              icon: null,
              run: async () => undefined,
            },
            action("action:project", "Project settings"),
          ],
        },
      ],
      query: "pr",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
    });
    expect(prGroups.flatMap((group) => group.items.map((item) => item.value))).toEqual([
      "action:open-prs",
      "action:project",
    ]);
    expect(labels("up")).toEqual(["Actions", "Threads"]);
    expect(labels("pnpm up")).toEqual(["Threads"]);
  });

  it("reuses a thread's search subject across builds", () => {
    const threads = [makeThread({ title: "Upgrade to pnpm 12" })];
    const build = () =>
      buildThreadActionItems({
        threads,
        projectByKey: new Map(),
        icon: null,
        runThread: async () => undefined,
      })[0]?.threadSearch;

    expect(build()).toBe(build());
  });

  it("hides subagent threads and delegated tasks but keeps forks", () => {
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    const items = buildThreadActionItems({
      threads: [
        makeThread({ id: parentId, title: "Parent" }),
        makeThread({
          id: delegatedId,
          title: "Delegated task",
          delegatedFrom: {
            environmentId: LOCAL_ENVIRONMENT_ID,
            threadId: parentId,
            title: "Parent",
          },
        }),
        makeThread({
          id: ThreadId.make("subagent"),
          title: "Subagent",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThread({
          id: ThreadId.make("fork"),
          title: "Fork",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "fork",
          },
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    expect(items.map((item) => item.value).toSorted()).toEqual([
      "thread:environment-local:fork",
      "thread:environment-local:parent",
    ]);
  });

  it("ranks word-start title matches above newer mid-word matches", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("mid-word"),
          title: "Fix oauth redirect",
          updatedAt: "2026-03-20T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("word-start"),
          title: "Clean up auth tokens",
          updatedAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("branch-word-start"),
          title: "Refactor login",
          branch: "feature/auth-cleanup",
          updatedAt: "2026-03-01T00:00:00.000Z",
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "auth",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });

    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "thread:environment-local:word-start",
      "thread:environment-local:branch-word-start",
      "thread:environment-local:mid-word",
    ]);
  });

  it("excludes orphan remote delegates and departed handoff copies even outside delegatedUnderParent", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({ id: ThreadId.make("listed"), title: "Deploy fix" }),
        makeThread({
          id: ThreadId.make("orphan-delegate"),
          title: "Deploy fix",
          delegatedFrom: {
            environmentId: EnvironmentId.make("env-remote"),
            threadId: ThreadId.make("archived-parent"),
            title: "Deploy fix",
          },
        }),
        makeThread({
          id: ThreadId.make("departed-copy"),
          title: "Deploy fix",
          handoff: {
            handoffId: "h-1",
            state: "departed",
            environmentId: EnvironmentId.make("env-remote"),
            label: "Remote",
            threadId: ThreadId.make("continued"),
          },
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    expect(items.map((item) => item.value)).toEqual(["thread:environment-local:listed"]);
  });

  it("strips home-directory prefixes from project search terms while preserving description", () => {
    const project = {
      id: PROJECT_ID,
      environmentId: LOCAL_ENVIRONMENT_ID,
      title: "Web App",
      displayName: "Web App",
      workspaceRoot: "/Users/theo/code/web-app",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    };
    const [item] = buildProjectActionItems({
      projects: [project],
      valuePrefix: "project",
      icon: () => null,
      runProject: async () => undefined,
    });

    expect(item?.description).toBe("/Users/theo/code/web-app");
    expect(item?.searchTerms).toContain("code/web-app");
    expect(item?.searchTerms.join(" ").toLowerCase()).not.toContain("theo");
    expect(item?.searchTerms.join(" ").toLowerCase()).not.toContain("users");
  });

  it("does not match scratch threads on the 'No project' placeholder title", () => {
    const scratchProjectId = ProjectId.make("scratch");
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("scratch-1"),
          projectId: scratchProjectId,
          title: "Quick investigation",
        }),
      ],
      projectByKey: new Map([
        [`${LOCAL_ENVIRONMENT_ID}:${scratchProjectId}`, { title: "No project", isScratch: true }],
      ]),
      icon: null,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "project",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });

    expect(groups).toEqual([]);
  });
});

it.each(["#10839", "https://github.com/pingdotgg/t3code/pull/10839"])(
  "finds linked threads from PR query %s",
  (query) => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          title: "Implementation",
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 10839,
              url: "https://github.com/pingdotgg/t3code/pull/10839",
              source: "manual",
              linkedAt: "2026-09-08T00:00:00Z",
              snapshot: null,
              stack: null,
            },
          ],
        }),
        makeThread({ id: ThreadId.make("unrelated"), title: "Other work" }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query,
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });
    expect(groups.flatMap((group) => group.items.map((item) => item.title))).toEqual([
      "Implementation",
    ]);
  },
);

describe("command palette search return", () => {
  const picker = { addonIcon: null, groups: [] };

  it("restores each parent query when backing out of nested pickers", () => {
    let state = createCommandPaletteSearchState(">new thread");
    state = reduceCommandPaletteSearchState(state, { type: "push", view: picker });
    expect(state.query).toBe("");
    state = reduceCommandPaletteSearchState(state, { type: "query", query: "remote project" });
    state = reduceCommandPaletteSearchState(state, {
      type: "push",
      view: { ...picker, initialQuery: "~/" },
    });
    expect(state.query).toBe("~/");

    state = reduceCommandPaletteSearchState(state, { type: "query", query: "" });
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe("remote project");
    expect(state.views).toHaveLength(1);
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe(">new thread");
    expect(state.views).toHaveLength(0);
  });

  it("cannot return to an old picker after a new search replaces it", () => {
    let state = reduceCommandPaletteSearchState(createCommandPaletteSearchState("old"), {
      type: "push",
      view: picker,
    });
    state = reduceCommandPaletteSearchState(state, { type: "reset", query: "fresh" });
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe("fresh");
    expect(state.views).toHaveLength(0);
  });
});

describe("returning from file and content search", () => {
  const root: CommandPaletteUiState = {
    open: true,
    mode: "command",
    openIntent: null,
    session: 0,
  };
  const query = "https://github.com/acme/web/pull/7";
  const context = {
    query,
    linkedThreadSearch: {
      kind: "search" as const,
      query,
      linkedThreads: {
        environmentId: EnvironmentId.make("remote"),
        threads: [
          {
            id: ThreadId.make("linked-thread"),
            projectId: ProjectId.make("project"),
            title: "Completed work",
            archivedAt: "2026-09-01T00:00:00.000Z",
          },
        ],
      },
    },
  };

  it.each(["files", "content", "classes", "symbols", "recentFiles"] as const)(
    "Escape from %s restores the query and linked-thread results",
    (mode) => {
      const child = reduceCommandPaletteUiState(root, { _tag: "OpenChildSearch", mode, context });
      expect(child.mode).toBe(mode);
      expect(escapeGoesBack(child)).toBe(true);
      const returned = reduceCommandPaletteUiState(child, { _tag: "BackToCommand" });
      expect(returned).toEqual({ ...root, restoredSearch: context });
      expect(reduceCommandPaletteUiState(returned, { _tag: "BackToCommand" })).toEqual(returned);
    },
  );

  it("Escape closes a popup over the code that its own key opened", () => {
    for (const mode of ["structure", "recentFiles"] as const) {
      const popup = reduceCommandPaletteUiState(
        { ...root, open: false },
        { _tag: "ToggleMode", mode },
      );
      expect(popup).toMatchObject({ open: true, mode });
      expect(escapeGoesBack(popup)).toBe(false);
    }
    for (const mode of ["classes", "symbols"] as const) {
      const search = reduceCommandPaletteUiState(
        { ...root, open: false },
        { _tag: "ToggleMode", mode },
      );
      expect(escapeGoesBack(search)).toBe(true);
    }
    expect(escapeGoesBack(root)).toBe(false);
  });

  it("closing a child search discards its return context before reopening", () => {
    const child: CommandPaletteUiState = { ...root, mode: "files", parentSearch: context };
    const closed = reduceCommandPaletteUiState(child, { _tag: "SetOpen", open: false });
    expect(closed).toEqual({ open: false, mode: "files", openIntent: null, session: 0 });
    expect(reduceCommandPaletteUiState(closed, { _tag: "BackToCommand" })).toEqual(closed);
    expect(reduceCommandPaletteUiState(closed, { _tag: "SetOpen", open: true })).toEqual({
      ...root,
      session: root.session + 1,
    });
  });
});

it("resolves project metadata and browse roots within the active environment", () => {
  const local = { title: "Local project", workspaceRoot: "/local/repo" };
  const remote = { title: "Remote project", workspaceRoot: "/remote/repo" };
  const projects = new Map([
    ["local:shared-project", local],
    ["remote:shared-project", remote],
  ]);
  expect(
    resolveCommandPaletteProject(projects, EnvironmentId.make("local"), PROJECT_ID),
  ).toBeUndefined();
  const sharedId = ProjectId.make("shared-project");
  expect(resolveCommandPaletteProject(projects, EnvironmentId.make("local"), sharedId)).toBe(local);
  expect(resolveCommandPaletteProject(projects, EnvironmentId.make("remote"), sharedId)).toBe(
    remote,
  );
  expect(resolveCommandPaletteProject(projects, null, sharedId)).toBeUndefined();
  expect(resolveCommandPaletteProject(projects, EnvironmentId.make("local"), null)).toBeUndefined();
});

describe("newThreadNoProjectIndex", () => {
  const entry = (pinned = false, isPreferred = false, isScratch = false) => ({
    pinned,
    isPreferred,
    isScratch,
  });

  it("goes after the pinned projects and the first unpinned one", () => {
    expect(newThreadNoProjectIndex([entry(false, true), entry(true), entry(true), entry()])).toBe(
      3,
    );
    expect(newThreadNoProjectIndex([entry(false, true), entry(), entry(false, false, true)])).toBe(
      1,
    );
  });

  it("keeps a pinned or current scratch project in its own place", () => {
    expect(newThreadNoProjectIndex([entry(false, true, true), entry()])).toBe(0);
    expect(newThreadNoProjectIndex([entry(true), entry(true, false, true), entry()])).toBe(1);
  });
});
