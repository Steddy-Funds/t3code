import { RegistryContext } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  Signer,
  type IdentityRosterSnapshot,
  type MessageSignature,
  type ServerProvider,
  type UnifiedSettings,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { createModelCapabilities } from "@t3tools/shared/model";
import { act, render } from "../../../test/render";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings";
import { ConfirmDialogHost } from "../ConfirmDialogHost";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");
const task: ScheduledTask = {
  id: ScheduledTaskId.make("nightly"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId,
  threadId: ThreadId.make("older-thread"),
  sendMode: "queue",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

const builtInTask: ScheduledTask = {
  ...task,
  id: ScheduledTaskId.make("machine-buckets"),
  title: "Machine buckets",
  builtIn: "machine-buckets",
  threadId: null,
  schedule: {
    type: "load",
    condition: { metric: "unbucketedSharePercent", op: ">=", threshold: 25, sustainSeconds: 0 },
    clear: { metric: "unbucketedSharePercent", op: "<=", threshold: 15, sustainSeconds: 0 },
  },
};

// Stands in for the thread family read the editor makes when the shell lacks the bound thread.
const threadFamilyRead = {
  snapshotSequence: 1,
  threads: [
    {
      id: task.threadId,
      title: "Fix login bug",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    },
  ],
};

const state = vi.hoisted(() => ({
  connected: true,
  tasksLoaded: true,
  remove: vi.fn(),
  tasks: [] as ScheduledTask[],
  secondary: false,
  loadSchedules: false,
  secondaryLoadSchedules: false,
  autoBuckets: false,
  autoBucketsSetting: null as boolean | null,
  signedMessages: false,
  roster: null as IdentityRosterSnapshot | null,
  canWriteSettings: true,
  settingsPatches: [] as unknown[],
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  settings: null as unknown as UnifiedSettings,
  upsert: vi.fn(),
}));
const secondaryId = EnvironmentId.make("secondary");
const permissions = new Map<string, Atom.Writable<boolean>>();
type TaskList = { readonly tasks: ReadonlyArray<ScheduledTask>; readonly timeZone: string };
// The list each machine streams when several are in scope; unset machines are still loading.
const taskLists = new Map<string, Atom.Writable<AsyncResult.AsyncResult<TaskList>>>();
function taskList(id: string) {
  const existing = taskLists.get(id);
  if (existing) return existing;
  const created = Atom.make<AsyncResult.AsyncResult<TaskList>>(AsyncResult.initial());
  taskLists.set(id, created);
  return created;
}

function setup() {
  state.connected = true;
  state.tasksLoaded = true;
  state.remove.mockReset().mockReturnValue(Effect.succeed({ id: task.id }));
  state.tasks = [task];
  state.secondary = false;
  state.loadSchedules = false;
  state.secondaryLoadSchedules = false;
  state.autoBuckets = false;
  state.autoBucketsSetting = null;
  state.signedMessages = false;
  state.roster = null;
  state.canWriteSettings = true;
  state.settingsPatches = [];
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([]);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.upsert.mockReset().mockReturnValue(Effect.succeed({ id: task.id }));
  permissions.clear();
  taskLists.clear();
  permissions.set(environmentId, Atom.make(true));
  permissions.set(secondaryId, Atom.make(true));
  permissions.set("", Atom.make(false));
}

function secondaryEnvironment() {
  const entry = environment();
  return {
    ...entry,
    environmentId: secondaryId,
    label: "Secondary",
    serverConfig: entry.serverConfig && {
      environment: {
        ...entry.serverConfig.environment,
        capabilities: { oneTimeSchedules: true, loadSchedules: state.secondaryLoadSchedules },
      },
    },
  };
}

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: ((_id: unknown, scope: string) =>
    scope === "settings:write" ? state.canWriteSettings : true) as never,
}));

function environment() {
  return {
    environmentId,
    label: "Laptop",
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
    connection: { phase: state.connected ? "connected" : "disconnected" },
    serverConfig: state.connected
      ? {
          environment: {
            platform: "linux",
            capabilities: {
              oneTimeSchedules: true,
              loadSchedules: state.loadSchedules,
              signedMessages: state.signedMessages,
            },
          },
        }
      : null,
  };
}

vi.mock(import("./SettingsScopeContext"), async (original) => {
  const scope = () => {
    const entry = environment();
    return {
      scope: { kind: "all", label: "All", members: [], environmentIds: [environmentId] },
      environments: state.secondary ? [entry, secondaryEnvironment()] : [entry],
      connectedEnvironments: state.connected
        ? state.secondary
          ? [entry, secondaryEnvironment()]
          : [entry]
        : [],
      environment: entry,
      target: null,
      targets: [],
    };
  };
  return {
    ...(await original()),
    useSettingsScope: scope as never,
  };
});
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    providersIgnoringCheckedAtAtom: (() => state.providers) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() =>
        Atom.make({
          environment: {
            capabilities: {
              machineAutoBuckets: state.autoBuckets,
              signedMessages: state.signedMessages,
            },
          },
        })) as never,
      settingsValueAtom: (() =>
        Atom.make(
          state.autoBucketsSetting === null
            ? null
            : { machineResources: { autoBuckets: { enabled: state.autoBucketsSetting } } },
        )) as never,
      deleteScheduledTask: {
        ...actual.serverEnvironment.deleteScheduledTask,
        run: state.remove,
      },
      scheduledTasksLive: (({ environmentId }: { environmentId: string }) =>
        taskList(environmentId)) as never,
      upsertScheduledTask: {
        ...actual.serverEnvironment.upsertScheduledTask,
        run: state.upsert,
        permissionAtom: (id: string | null) => permissions.get(id ?? "")!,
      },
    },
  };
});
vi.mock(import("../../state/identity"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    identityEnvironment: {
      ...actual.identityEnvironment,
      roster: (() =>
        Atom.make(
          state.roster === null ? AsyncResult.initial() : AsyncResult.success(state.roster),
        )) as never,
    },
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    threadFamilies: { ...actual.threadFamilies, familyAtom: (() => threadFamilyRead) as never },
  };
});
// Mirrors the real query: a null request (disconnected environment) has no data.
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => ({
    data:
      request === null || request === threadFamilyRead
        ? request
        : { tasks: state.tasksLoaded ? state.tasks : [] },
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((id: EnvironmentId) =>
    id === secondaryId ? secondaryEnvironment() : environment()) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [{ id: projectId, environmentId, title: "Project" }]) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => state.settings) as never,
  useUpdateEnvironmentSettings: (() => (patch: unknown) => {
    state.settingsPatches.push(patch);
  }) as never,
}));

function setupEffortTask() {
  setup();
  const selection = {
    ...task.modelSelection,
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  state.tasks = [{ ...task, threadId: null, modelSelection: selection }];
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS, defaultModelSelection: selection };
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([
    {
      instanceId: selection.instanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-03T00:00:00.000Z",
      models: [
        {
          slug: selection.model,
          name: "GPT-5.4",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                type: "select",
                options: [
                  { id: "low", label: "Low", isDefault: true },
                  { id: "high", label: "High" },
                ],
                currentValue: "low",
              },
            ],
          }),
        },
        { slug: "plain", name: "Plain model", isCustom: false, capabilities: null },
        { slug: "gpt-5.5", name: "Bound model", isCustom: false, capabilities: null },
      ],
      skills: [],
      slashCommands: [],
    },
  ]);
  return selection;
}

async function fillTitleAndPrompt() {
  await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Effort task");
  await userEvent.fill(page.getByRole("textbox", { name: "Prompt", exact: true }), "Review issues");
}

describe("ScheduledTasksSettings", () => {
  it("shows why the linked task is missing and still lets you use a template", async () => {
    setup();
    state.tasks = [];
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await expect.element(screen.getByText("Task unavailable")).toBeVisible();
    await expect.element(screen.getByText(/This task was deleted/)).toBeVisible();
    await expect.element(screen.getByText("No scheduled tasks yet")).toBeVisible();
    await expect.element(screen.getByText("How a run works")).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Use template" }).first().click();
    await expect
      .element(page.getByRole("dialog").getByRole("textbox", { name: "Name" }))
      .not.toHaveValue("");
  });

  it("only deletes a scheduled task after confirmation, including after cancelling", async () => {
    setup();
    await using screen = await render(
      <>
        <ScheduledTasksSettings />
        <ConfirmDialogHost />
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    expect(state.remove).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    expect(state.remove).not.toHaveBeenCalled();
    await expect
      .element(screen.getByRole("button", { name: "Actions for Review issues" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Confirm", exact: true }));
    await vi.waitFor(() =>
      expect(state.remove).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: task.id },
      }),
    );
  });

  it.each([false])(
    "keeps model options when the same model is reselected (existing task: %s)",
    async (editing) => {
      const selection = setupEffortTask();
      await using screen = await render(
        <ScheduledTasksSettings {...(editing ? { taskId: task.id } : {})} />,
      );
      if (!editing) {
        await screen.getByRole("button", { name: "New task" }).click();
        await page.getByRole("combobox", { name: "Workspace" }).click();
        await page.getByRole("option", { name: "Use the project checkout" }).click();
      }
      await fillTitleAndPrompt();
      await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
      await page.getByRole("option", { name: /GPT-5.4/ }).click();
      await expect.element(page.getByRole("button", { name: "High", exact: true })).toBeVisible();
      await page.getByRole("button", { name: editing ? "Save task" : "Create task" }).click();
      await vi.waitFor(() =>
        expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
          environmentId,
          input: expect.objectContaining({ modelSelection: selection }),
        }),
      );
    },
  );

  it("saves a changed effort and drops options when switching models", async () => {
    const selection = setupEffortTask();
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await fillTitleAndPrompt();
    await page.getByRole("button", { name: "High", exact: true }).click();
    await page.getByRole("menuitemradio", { name: /^Low/ }).click();
    await expect.element(page.getByRole("button", { name: "Low", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          modelSelection: {
            ...selection,
            options: expect.arrayContaining([{ id: "reasoningEffort", value: "low" }]),
          },
        }),
      }),
    );

    await screen.rerender(<ScheduledTasksSettings />);
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
    await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
    await page.getByRole("option", { name: /Plain model/ }).click();
    expect(page.getByRole("button", { name: "High", exact: true }).query()).toBeNull();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          modelSelection: { instanceId: selection.instanceId, model: "plain" },
        }),
      }),
    );
  });
  it("creates on a permitted secondary and reacts to permission changes", async () => {
    setup();
    state.secondary = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(permissions.get(environmentId)!, false);
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );
    const create = screen.getByRole("button", { name: "New task" });
    await expect.element(create).toBeEnabled();
    await act(() => registry.set(permissions.get(secondaryId)!, false));
    await expect.element(create).toBeDisabled();
    await act(() => registry.set(permissions.get(secondaryId)!, true));
    await expect.element(create).toBeEnabled();
    await create.click();
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Secondary");
  });

  it("waits for every machine before saying there are no tasks", async () => {
    setup();
    state.secondary = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(taskList(secondaryId), AsyncResult.success({ tasks: [], timeZone: "UTC" }));
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );
    await expect
      .element(screen.getByRole("status", { name: "Loading scheduled tasks…" }))
      .toBeVisible();
    await expect.element(screen.getByText("No scheduled tasks")).not.toBeInTheDocument();

    await act(() =>
      registry.set(
        taskList(environmentId),
        AsyncResult.success({ tasks: [task], timeZone: "UTC" }),
      ),
    );
    await expect.element(screen.getByText("Review issues")).toBeVisible();
    await expect.element(screen.getByText("No scheduled tasks")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("status", { name: "Loading scheduled tasks…" }))
      .not.toBeInTheDocument();
  });

  it("keeps the permitted representative as the creation target", async () => {
    setup();
    state.secondary = true;
    await using screen = await render(<ScheduledTasksSettings />);
    await screen.getByRole("button", { name: "New task" }).click();
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Laptop");
  });

  it("disables creation without a connected target", async () => {
    setup();
    state.connected = false;
    await using screen = await render(<ScheduledTasksSettings />);
    await expect.element(screen.getByRole("button", { name: "New task" })).toBeDisabled();
  });

  it("keeps a linked task's unsaved edits across a disconnect and reconnect", async () => {
    setup();
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await expect.element(page.getByRole("dialog").getByText("Fix login bug")).toBeVisible();
    const name = page.getByRole("dialog").getByRole("textbox", { name: "Name" });
    await expect.element(name).toHaveValue("Review issues");
    await userEvent.fill(name, "Review stale issues");

    state.connected = false;
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);

    await expect.element(name).toHaveValue("Review stale issues");

    state.connected = true;
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
    await expect.element(name).toHaveValue("Review stale issues");
  });

  it("offers no model choice for a task bound to a thread, whose runs use the thread's model", async () => {
    setupEffortTask();
    state.tasks = [{ ...state.tasks[0]!, threadId: task.threadId }];
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await expect.element(page.getByRole("dialog").getByText("Fix login bug")).toBeVisible();
    const enabledPicker = document.querySelector(
      '[role="dialog"] [data-chat-provider-model-picker]:not(:disabled)',
    );
    expect(enabledPicker).toBeNull();
    expect(page.getByRole("button", { name: "High", exact: true }).query()).toBeNull();
    await expect
      .element(page.getByRole("dialog").getByRole("button", { name: "Bound model", exact: true }))
      .toBeDisabled();
  });

  it("keeps an editor the user opened when the linked task loads later", async () => {
    setup();
    state.tasksLoaded = false;
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await userEvent.click(page.getByRole("button", { name: "New task" }));
    const dialog = page.getByRole("dialog");
    const name = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.fill(name, "My draft");

    state.tasksLoaded = true;
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);

    await expect.element(dialog.getByRole("heading", { name: "New task" })).toBeInTheDocument();
    await expect.element(name).toHaveValue("My draft");
  });

  it("offers On load only where the target environment supports it", async () => {
    setup();
    state.secondary = true;
    await using screen = await render(<ScheduledTasksSettings />);
    await screen.getByRole("button", { name: "New task" }).click();
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Every interval")).toBeVisible();
    expect(dialog.getByText("On load").query()).toBeNull();
  });

  it("drops an On load draft when Runs on moves to an environment without it", async () => {
    setup();
    state.secondary = true;
    state.loadSchedules = true;
    await using screen = await render(<ScheduledTasksSettings />);
    await screen.getByRole("button", { name: "New task" }).click();
    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByText("On load"));
    await expect.element(dialog.getByLabelText("Machine status")).toBeVisible();
    await userEvent.click(page.getByLabelText("Runs on"));
    await userEvent.click(page.getByRole("option", { name: /Secondary/ }));
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Secondary");
    expect(dialog.getByText("On load").query()).toBeNull();
    expect(dialog.getByLabelText("Machine status").query()).toBeNull();
  });

  it("shows a built-in task without edit or delete, and keeps its deep link closed", async () => {
    setup();
    state.tasks = [builtInTask];
    await using screen = await render(<ScheduledTasksSettings taskId={builtInTask.id} />);
    await expect.element(screen.getByText("Built-in")).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "Machine settings" })).toBeVisible();
    await expect
      .element(screen.getByText(/On load · unbucketed share ≥ 25% · clears when/))
      .toBeVisible();
    expect(page.getByRole("dialog").query()).toBeNull();
    await expect
      .element(screen.getByRole("switch", { name: "Enable Machine buckets" }))
      .toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Machine buckets" }));
    await expect.element(page.getByRole("menuitem", { name: "Run now" })).toBeVisible();
    expect(page.getByRole("menuitem", { name: "Edit" }).query()).toBeNull();
    expect(page.getByRole("menuitem", { name: "Delete" }).query()).toBeNull();
  });

  it.each([
    ["without the capability", false, true],
    ["without settings write", true, false],
  ])("keeps the built-in switch read-only %s", async (_label, autoBuckets, canWrite) => {
    setup();
    state.tasks = [builtInTask];
    state.autoBuckets = autoBuckets;
    state.canWriteSettings = canWrite;
    await using screen = await render(<ScheduledTasksSettings />);
    await expect
      .element(screen.getByRole("switch", { name: "Enable Machine buckets" }))
      .toBeDisabled();
  });

  it.each([
    ["from the task when settings are not loaded", undefined, null],
    // Blocked keeps the task off, so the switch shows the setting the click flips.
    ["from the setting while blocked", "No provider available", true],
  ] as const)(
    "pauses the built-in task through its machine setting, %s",
    async (_label, block, setting) => {
      setup();
      state.tasks = [
        block === undefined
          ? builtInTask
          : { ...builtInTask, enabled: false, blockedByPolicy: block },
      ];
      state.autoBuckets = true;
      state.autoBucketsSetting = setting;
      await using screen = await render(<ScheduledTasksSettings />);
      const toggle = screen.getByRole("switch", { name: "Enable Machine buckets" });
      await expect.element(toggle).toBeEnabled();
      await expect.element(toggle).toBeChecked();
      if (block !== undefined)
        await expect.element(screen.getByText(new RegExp(`· ${block}$`))).toBeVisible();
      await userEvent.click(toggle);
      expect(state.settingsPatches).toEqual([
        { machineResources: { autoBuckets: { enabled: false } } },
      ]);
    },
  );

  it("keeps a new task's draft when the user clicks outside the editor", async () => {
    setup();
    await using _screen = await render(<ScheduledTasksSettings />);
    await userEvent.click(page.getByRole("button", { name: "New task" }));
    const dialog = page.getByRole("dialog");
    const name = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.fill(name, "My draft");

    await userEvent.click(document.body, { position: { x: 1, y: 1 } });

    await expect.element(dialog).toHaveAttribute("data-open");
    await expect.element(name).toHaveValue("My draft");
  });

  it("shows signed, removed-key, and unsigned prompt marks and warns before dropping a signature in a non-signing editor", async () => {
    setup();
    state.signedMessages = true;
    const activeFp = "A".repeat(40);
    const removedFp = "B".repeat(40);
    state.roster = {
      keys: [
        {
          fingerprint: activeFp,
          person: "Morgan Reed",
          github: ["mreed-acme"],
          role: "person",
          publicKey: "pub",
          pinnedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
          manuallyPinned: true,
        },
        {
          fingerprint: removedFp,
          person: "Morgan Reed",
          github: ["mreed-old"],
          role: "person",
          publicKey: "pub",
          pinnedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
          removedAt: IsoDateTime.make("2026-02-01T00:00:00.000Z"),
          manuallyPinned: true,
        },
      ],
      log: [],
      hasRecoveryBreak: false,
      updatedAt: IsoDateTime.make("2026-02-01T00:00:00.000Z"),
    };

    const validSig: MessageSignature = {
      statement: {
        version: 1,
        signers: [Signer.make("github:mreed-acme")],
        to: { environmentId, threadId: ThreadId.make(task.id) },
        id: MessageId.make(task.id),
        date: IsoDateTime.make("2026-01-05T12:00:00.000Z"),
        kind: "schedule",
        files: [],
      },
      armored: "-----BEGIN PGP SIGNATURE-----\nAAAA\n-----END PGP SIGNATURE-----",
      fingerprint: activeFp,
      checkedAt: IsoDateTime.make("2026-01-05T12:00:01.000Z"),
      verdict: { is: "valid" },
    };
    const removedSig: MessageSignature = {
      ...validSig,
      fingerprint: removedFp,
      verdict: { is: "bad", why: "key_removed" },
    };

    const signedTask: ScheduledTask = { ...task, title: "Signed task", signature: validSig };
    const removedTask: ScheduledTask = {
      ...task,
      id: ScheduledTaskId.make("removed"),
      title: "Removed key task",
      signature: removedSig,
    };
    const unsignedTask: ScheduledTask = {
      ...task,
      id: ScheduledTaskId.make("unsigned"),
      title: "Unsigned task",
    };
    state.tasks = [signedTask, removedTask, unsignedTask];

    await using screen = await render(<ScheduledTasksSettings />);
    await expect
      .element(screen.getByLabelText(/Prompt signed by Morgan Reed \(@mreed-acme\)/))
      .toBeVisible();
    await expect
      .element(
        screen.getByLabelText(/Prompt signed by Morgan Reed \(@mreed-old\); key was removed/),
      )
      .toBeVisible();
    await expect.element(screen.getByLabelText("Prompt is not signed")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Actions for Signed task" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Edit" }));
    const dialog = page.getByRole("dialog");
    await expect
      .element(dialog.getByText("Editing the prompt from this client will drop its signature."))
      .toBeVisible();
    const promptInput = dialog.getByRole("textbox", { name: "Prompt" });
    await userEvent.fill(promptInput, "Changed prompt text");
    await expect
      .element(
        dialog.getByText("Saving this prompt edit from this client will drop its signature."),
      )
      .toBeVisible();
  });

  it("hides the unsigned prompt mark when the roster is empty", async () => {
    setup();
    state.signedMessages = true;
    state.roster = {
      keys: [],
      log: [],
      hasRecoveryBreak: false,
      updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    };
    state.tasks = [task];

    await using screen = await render(<ScheduledTasksSettings />);
    await expect.element(screen.getByText("Review issues")).toBeVisible();
    expect(screen.getByLabelText("Prompt is not signed").query()).toBeNull();
  });
});
