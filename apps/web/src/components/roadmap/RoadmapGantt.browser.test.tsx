import "~/index.css";
import {
  EnvironmentId,
  ProgressCheckpointId,
  ProjectId,
  RoadmapInitiativeId,
  ThreadId,
  type IsoCalendarDate,
  type RoadmapInitiativeSummary,
  type ThreadProgressRollup,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { fakeTimers, render } from "../../../test/render";
import type { GanttZoomLevel } from "./ganttMath";
import { RoadmapGantt } from "./RoadmapGantt";
import { RoadmapInitiativeDialog } from "./RoadmapInitiativeDialog";
import { ThreadProgressHeaderView } from "./ThreadProgressHeader";
import { openThreadProgressPopover } from "./threadProgressPopoverState";

const FOUNDATION_INIT_ID = RoadmapInitiativeId.make("init-foundation");
const CHECKOUT_INIT_ID = RoadmapInitiativeId.make("init-checkout");
const THREAD_API = ThreadId.make("thread-api");
const THREAD_WEB = ThreadId.make("thread-web");

const sampleInitiatives: ReadonlyArray<RoadmapInitiativeSummary> = [
  {
    id: FOUNDATION_INIT_ID,
    title: "Core Ledger Foundation",
    description: "Database schema and ledger primitives",
    startDate: "2026-12-10",
    targetDate: "2026-12-20",
    status: "active",
    scoreLabel: "pts",
    registeredThreadIds: [],
    dependsOnInitiativeIds: [],
    slip: null,
    pointsTotal: 10,
    pointsCompleted: 7,
    percent: 70,
    checkpointsTotal: 0,
    checkpointsCompleted: 0,
    contributingThreadCount: 1,
    threads: [],
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-25T12:00:00.000Z",
  },
  {
    id: CHECKOUT_INIT_ID,
    title: "Q1 Checkout Rewrite",
    description: "End-to-end payment modernization",
    startDate: "2026-12-15",
    targetDate: "2027-01-20",
    status: "active",
    scoreLabel: "pts",
    registeredThreadIds: [THREAD_API, THREAD_WEB],
    dependsOnInitiativeIds: [FOUNDATION_INIT_ID],
    slip: {
      atRisk: true,
      maxSlipDays: 5,
      blockingPredecessorIds: [FOUNDATION_INIT_ID],
      causes: [
        {
          predecessorId: FOUNDATION_INIT_ID,
          predecessorKind: "initiative",
          predecessorTitle: "Core Ledger Foundation",
          kind: "overlap",
          slipDays: 5,
          predecessorTargetDate: "2026-12-20",
        },
      ],
    },
    pointsTotal: 21,
    pointsCompleted: 13,
    percent: 62,
    checkpointsTotal: 4,
    checkpointsCompleted: 3,
    contributingThreadCount: 2,
    threads: [
      {
        threadId: THREAD_API,
        title: "Payment Ledger API",
        projectId: ProjectId.make("proj-acme"),
        parentThreadId: null,
        registeredDirectly: true,
        depth: 0,
        status: "in_progress",
        scoreLabel: "pts",
        pointsTotal: 8,
        pointsCompleted: 5,
        percent: 63,
        startDate: "2026-12-16",
        targetDate: "2026-12-28",
        checkpoints: [
          {
            id: ProgressCheckpointId.make("cp-1"),
            label: "Schema",
            points: 3,
            done: true,
            completedAt: "2026-12-20T00:00:00.000Z",
          },
          {
            id: ProgressCheckpointId.make("cp-2"),
            label: "Webhooks",
            points: 5,
            done: false,
            completedAt: null,
          },
        ],
        checkpointsTotal: 2,
        checkpointsCompleted: 1,
        dependsOnThreadIds: [],
        slip: null,
      },
      {
        threadId: THREAD_WEB,
        title: "Cart & Billing UI",
        projectId: ProjectId.make("proj-acme"),
        parentThreadId: null,
        registeredDirectly: true,
        depth: 0,
        status: "in_progress",
        scoreLabel: "pts",
        pointsTotal: 13,
        pointsCompleted: 5,
        percent: 38,
        startDate: "2026-12-22",
        targetDate: "2027-01-16",
        checkpoints: [
          {
            id: ProgressCheckpointId.make("cp-3"),
            label: "Checkout drawer",
            points: 5,
            done: true,
            completedAt: "2026-12-24T00:00:00.000Z",
          },
          {
            id: ProgressCheckpointId.make("cp-4"),
            label: "Card element",
            points: 8,
            done: false,
            completedAt: null,
          },
        ],
        checkpointsTotal: 2,
        checkpointsCompleted: 1,
        dependsOnThreadIds: [THREAD_API],
        slip: {
          atRisk: true,
          maxSlipDays: 6,
          blockingPredecessorIds: [THREAD_API],
          causes: [
            {
              predecessorId: THREAD_API,
              predecessorKind: "thread",
              predecessorTitle: "Payment Ledger API",
              kind: "overlap",
              slipDays: 6,
              predecessorTargetDate: "2026-12-28",
            },
          ],
        },
      },
    ],
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-25T12:00:00.000Z",
  },
];

function GanttHarness(props: {
  readonly zoom?: GanttZoomLevel;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onDeleteInitiative?: (initiative: RoadmapInitiativeSummary) => void;
  readonly onRescheduleInitiative?: (
    initiative: RoadmapInitiativeSummary,
    startDate: IsoCalendarDate,
    targetDate: IsoCalendarDate,
  ) => Promise<boolean>;
  readonly onRescheduleThread?: (
    threadId: ThreadId,
    startDate: IsoCalendarDate,
    targetDate: IsoCalendarDate,
  ) => Promise<boolean>;
}) {
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<RoadmapInitiativeId>>(
    () => new Set(),
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);
  return (
    <div className="flex h-[520px] w-full flex-col">
      <RoadmapGantt
        initiatives={sampleInitiatives}
        todayIso="2026-12-25"
        zoom={props.zoom ?? "weeks"}
        collapsedIds={collapsedIds}
        canOperate
        scrollContainerRef={scrollRef}
        onToggleCollapse={(id) => {
          setCollapsedIds((current) => {
            const next = new Set(current);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
          });
        }}
        onOpenThread={props.onOpenThread}
        onEditInitiative={() => {}}
        onDeleteInitiative={props.onDeleteInitiative ?? (() => {})}
        {...(props.onRescheduleInitiative
          ? { onRescheduleInitiative: props.onRescheduleInitiative }
          : {})}
        {...(props.onRescheduleThread ? { onRescheduleThread: props.onRescheduleThread } : {})}
      />
    </div>
  );
}

describe("RoadmapGantt", () => {
  it("renders initiative progress, SVG dependency edges, slip popover auto-shift, collapse, and delete confirmation", async () => {
    const onOpenThread = vi.fn();
    const onDeleteInitiative = vi.fn();
    const onRescheduleThread = vi.fn(async () => true);
    await page.viewport(1280, 900);
    await using screen = await render(
      <GanttHarness
        onOpenThread={onOpenThread}
        onDeleteInitiative={onDeleteInitiative}
        onRescheduleThread={onRescheduleThread}
      />,
    );

    await expect
      .element(screen.getByTestId(`roadmap-initiative-bar-${CHECKOUT_INIT_ID}`))
      .toHaveTextContent("Q1 Checkout Rewrite62% · 13/21 pts");
    await expect.element(screen.getByTestId("roadmap-today-line")).toBeInTheDocument();
    await expect.element(screen.getByTestId("roadmap-shared-grid")).toBeInTheDocument();
    await expect.element(screen.getByTestId("roadmap-dependency-svg")).toBeInTheDocument();
    await expect
      .element(screen.getByTestId(`roadmap-dep-edge-${FOUNDATION_INIT_ID}-${CHECKOUT_INIT_ID}`))
      .toHaveAttribute("data-blocking", "true");
    await expect
      .element(screen.getByTestId(`roadmap-dep-edge-${THREAD_API}-${THREAD_WEB}`))
      .toHaveAttribute("data-blocking", "true");

    await screen.getByTestId(`roadmap-slip-badge-${THREAD_WEB}`).click();
    await expect
      .element(page.getByTestId(`roadmap-slip-popover-${THREAD_WEB}`))
      .toBeInTheDocument();
    await page.getByTestId(`roadmap-autoshift-${THREAD_WEB}`).click();
    expect(onRescheduleThread).toHaveBeenCalledWith(THREAD_WEB, "2026-12-28", "2027-01-22");

    await screen.getByRole("button", { name: "Open thread Payment Ledger API" }).click();
    expect(onOpenThread).toHaveBeenCalledWith(THREAD_API);

    await screen.getByRole("button", { name: "Collapse Q1 Checkout Rewrite" }).click();
    await expect
      .element(screen.getByTestId(`roadmap-thread-row-${THREAD_API}`))
      .not.toBeInTheDocument();

    await screen.getByRole("button", { name: "Expand Q1 Checkout Rewrite" }).click();
    await expect
      .element(screen.getByTestId(`roadmap-thread-row-${THREAD_API}`))
      .toBeInTheDocument();

    await screen.getByRole("button", { name: "Delete Q1 Checkout Rewrite" }).click({ force: true });
    expect(onDeleteInitiative).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "Confirm delete Q1 Checkout Rewrite" }).click();
    expect(onDeleteInitiative).toHaveBeenCalledTimes(1);
  });

  it("supports pointer drag-to-reschedule, resize clamping, live date badge, rollback on error, and keyboard nudging", async () => {
    const onRescheduleInitiative = vi.fn(async () => true);
    let threadResult = true;
    const onRescheduleThread = vi.fn(async () => threadResult);
    await page.viewport(1280, 900);
    await using screen = await render(
      <GanttHarness
        zoom="days"
        onOpenThread={() => {}}
        onRescheduleInitiative={onRescheduleInitiative}
        onRescheduleThread={onRescheduleThread}
      />,
    );

    const initBar = screen.getByTestId(`roadmap-initiative-bar-${CHECKOUT_INIT_ID}`).element();
    const initRect = initBar.getBoundingClientRect();
    const startX = initRect.left + 40;
    const startY = initRect.top + initRect.height / 2;

    initBar.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        clientX: startX,
        clientY: startY,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, clientX: startX + 68, clientY: startY }),
    );
    await expect
      .element(screen.getByTestId("roadmap-drag-date-range"))
      .toHaveTextContent("Dec 17 → Jan 22");
    await expect.element(screen.getByTestId("roadmap-drag-date-delta")).toHaveTextContent("+2d");
    window.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, clientX: startX + 68, clientY: startY }),
    );
    expect(onRescheduleInitiative).toHaveBeenCalledWith(
      expect.objectContaining({ id: CHECKOUT_INIT_ID }),
      "2026-12-17",
      "2027-01-22",
    );

    threadResult = false;
    const resizeEnd = screen.getByTestId(`roadmap-resize-end-${THREAD_API}`).element();
    const resizeRect = resizeEnd.getBoundingClientRect();
    resizeEnd.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        clientX: resizeRect.left + 2,
        clientY: resizeRect.top + 8,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        clientX: resizeRect.left - 800,
        clientY: resizeRect.top + 8,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        clientX: resizeRect.left - 800,
        clientY: resizeRect.top + 8,
      }),
    );
    expect(onRescheduleThread).toHaveBeenCalledWith(THREAD_API, "2026-12-16", "2026-12-16");
    await expect
      .element(screen.getByTestId(`roadmap-thread-bar-${THREAD_API}`))
      .toHaveAttribute("data-target-date", "2026-12-28");

    threadResult = true;
    onRescheduleThread.mockClear();
    const threadButton = screen.getByRole("button", { name: "Open thread Payment Ledger API" });
    (threadButton.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    await expect
      .element(screen.getByTestId("roadmap-drag-date-range"))
      .toHaveTextContent("Dec 18 → Dec 30");
    await expect.element(screen.getByTestId("roadmap-drag-date-delta")).toHaveTextContent("+2d");
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByTestId("roadmap-drag-date-pill")).not.toBeInTheDocument();
    expect(onRescheduleThread).not.toHaveBeenCalled();

    await userEvent.keyboard("{ArrowRight}{Shift>}{ArrowRight}{/Shift}{Enter}");
    expect(onRescheduleThread).toHaveBeenCalledWith(THREAD_API, "2026-12-17", "2026-12-30");
  });

  it("validates fields, submits dependencies, and disables cycle-creating initiatives in RoadmapInitiativeDialog", async () => {
    const onSubmit = vi.fn();
    await page.viewport(1280, 900);
    await using _screen = await render(
      <RoadmapInitiativeDialog
        open
        onOpenChange={() => {}}
        initialInitiative={sampleInitiatives[0] ?? null}
        allInitiatives={sampleInitiatives}
        todayIso="2026-12-25"
        threads={[
          {
            id: THREAD_API,
            title: "Payment Ledger API",
            parentThreadId: null,
            projectName: "Acme Platform",
          },
          {
            id: THREAD_WEB,
            title: "Cart & Billing UI",
            parentThreadId: null,
            projectName: "Acme Platform",
          },
        ]}
        progressByThreadId={new Map()}
        saving={false}
        onSubmit={onSubmit}
      />,
    );

    const cycleCandidate = page.getByRole("button", { name: /Q1 Checkout Rewrite/ });
    await expect.element(cycleCandidate).toBeDisabled();

    await page.getByText("Payment Ledger API").click();
    await page.getByRole("button", { name: "Save changes", exact: true }).click();

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        id: FOUNDATION_INIT_ID,
        title: "Core Ledger Foundation",
        registeredThreadIds: [THREAD_API],
        dependsOnInitiativeIds: [],
      }),
    );
  });

  it("supports unscored Track progress opt-in, Command Palette trigger, inline editing, checkpoint deletion, and cycle-guarded dependencies", async () => {
    const envId = EnvironmentId.make("env-acme");
    const targetThread = ThreadId.make("thread-target");
    const prereqThread = ThreadId.make("thread-prereq");
    const downstreamThread = ThreadId.make("thread-downstream");
    const envThreads = [
      { id: targetThread, title: "Checkout API" },
      { id: prereqThread, title: "Schema Migration" },
      { id: downstreamThread, title: "Downstream Consumer" },
    ];
    const titleById = new Map(envThreads.map((item) => [item.id, item.title] as const));
    const depGraph = new Map<ThreadId, ReadonlyArray<ThreadId>>([
      [downstreamThread, [targetThread]],
    ]);

    const onUpdate = vi.fn(async () => true);
    const onDeleteCp = vi.fn(async () => true);
    const onSetInitThreads = vi.fn(async () => true);

    await page.viewport(1280, 900);
    await using screen = await render(
      <ThreadProgressHeaderView
        environmentId={envId}
        threadId={targetThread}
        roadmapSupported
        canOperate
        rollup={null}
        initiatives={[]}
        allInitiatives={sampleInitiatives}
        envThreads={envThreads}
        threadTitleById={titleById}
        threadDependencyGraph={depGraph}
        onOpenThread={() => {}}
        onOpenRoadmap={() => {}}
        onUpdateThreadProgress={onUpdate}
        onAddCheckpoint={async () => true}
        onToggleCheckpoint={async () => true}
        onDeleteCheckpoint={onDeleteCp}
        onSetInitiativeThreads={onSetInitThreads}
      />,
    );

    await expect.element(screen.getByTestId("thread-header-progress-pill")).not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId("thread-header-track-progress-button"))
      .toBeInTheDocument();

    openThreadProgressPopover(scopeThreadRef(envId, targetThread));
    await expect.element(page.getByTestId("thread-progress-setup-popover")).toBeInTheDocument();

    await userEvent.type(page.getByPlaceholder("Checkpoint label"), "API schema");
    await page.getByRole("button", { name: "Add initial checkpoint" }).click();
    await page.getByTestId("thread-progress-enable-button").click();

    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: targetThread,
        managed: true,
        checkpoints: [{ label: "API schema", points: 3, done: false }],
      }),
    );

    onUpdate.mockClear();
    const trackedRollup: ThreadProgressRollup = {
      threadId: targetThread,
      title: "Checkout API",
      projectId: ProjectId.make("proj-acme"),
      parentThreadId: null,
      managed: true,
      hasScore: true,
      status: "in_progress",
      scoreLabel: "pts",
      ownPointsTotal: 8,
      ownPointsCompleted: 3,
      pointsTotal: 8,
      pointsCompleted: 3,
      percent: 38,
      checkpoints: [
        {
          id: ProgressCheckpointId.make("cp-1"),
          label: "Schema",
          points: 3,
          done: true,
          completedAt: "2026-12-21T00:00:00.000Z",
        },
        {
          id: ProgressCheckpointId.make("cp-2"),
          label: "Endpoints",
          points: 5,
          done: false,
          completedAt: null,
        },
      ],
      checkpointsTotal: 2,
      checkpointsCompleted: 1,
      startDate: "2026-12-18",
      targetDate: "2026-12-30",
      dependsOnThreadIds: [],
      slip: null,
      updatedAt: "2026-12-25T12:00:00.000Z",
      childContributions: [],
      initiativeIds: [CHECKOUT_INIT_ID],
    };

    await screen.rerender(
      <ThreadProgressHeaderView
        environmentId={envId}
        threadId={targetThread}
        roadmapSupported
        canOperate
        rollup={trackedRollup}
        initiatives={[sampleInitiatives[1]!]}
        allInitiatives={sampleInitiatives}
        envThreads={envThreads}
        threadTitleById={titleById}
        threadDependencyGraph={depGraph}
        onOpenThread={() => {}}
        onOpenRoadmap={() => {}}
        onUpdateThreadProgress={onUpdate}
        onAddCheckpoint={async () => true}
        onToggleCheckpoint={async () => true}
        onDeleteCheckpoint={onDeleteCp}
        onSetInitiativeThreads={onSetInitThreads}
      />,
    );

    await expect.element(page.getByTestId("thread-progress-popover")).toBeInTheDocument();
    await page.getByTestId("thread-progress-edit-toggle").click();
    await expect.element(page.getByTestId("thread-progress-inline-editor")).toBeInTheDocument();
    await userEvent.clear(page.getByLabelText("Total"));
    await userEvent.type(page.getByLabelText("Total"), "10");
    await page.getByTestId("thread-progress-edit-save").click();
    expect(onUpdate).toHaveBeenCalledWith({
      threadId: targetThread,
      pointsTotal: 10,
      pointsCompleted: 3,
    });

    await page.getByTestId("thread-checkpoint-delete-cp-2").click({ force: true });
    expect(onDeleteCp).toHaveBeenCalledWith({
      threadId: targetThread,
      checkpointId: ProgressCheckpointId.make("cp-2"),
    });

    await page.getByTestId("thread-progress-add-dep-button").click();
    await expect.element(page.getByRole("button", { name: "Downstream Consumer" })).toBeDisabled();
    await page.getByRole("button", { name: "Schema Migration" }).click();
    expect(onUpdate).toHaveBeenCalledWith({
      threadId: targetThread,
      dependsOnThreadIds: [prereqThread],
    });
  });

  it("clears optimistic date overrides after save so later server updates appear, accounts for horizontal scroll during drag, suppresses click after Escape, and keeps sticky labels above bars", async () => {
    const onOpenThread = vi.fn();
    const onRescheduleInitiative = vi.fn(async () => true);
    const onRescheduleThread = vi.fn(async () => true);

    function StatefulGantt(props: {
      readonly initiatives: ReadonlyArray<RoadmapInitiativeSummary>;
      readonly todayIso?: IsoCalendarDate;
    }) {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      return (
        <div className="flex h-[520px] w-[760px] flex-col">
          <RoadmapGantt
            initiatives={props.initiatives}
            todayIso={props.todayIso ?? "2026-12-25"}
            zoom="days"
            collapsedIds={new Set()}
            canOperate
            scrollContainerRef={scrollRef}
            onToggleCollapse={() => {}}
            onOpenThread={onOpenThread}
            onEditInitiative={() => {}}
            onDeleteInitiative={() => {}}
            onRescheduleInitiative={onRescheduleInitiative}
            onRescheduleThread={onRescheduleThread}
          />
        </div>
      );
    }

    await page.viewport(1280, 900);
    await using screen = await render(<StatefulGantt initiatives={sampleInitiatives} />);

    const initBar = screen.getByTestId(`roadmap-initiative-bar-${CHECKOUT_INIT_ID}`).element();
    const initRect = initBar.getBoundingClientRect();
    initBar.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        clientX: initRect.left + 40,
        clientY: initRect.top + 12,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        clientX: initRect.left + 108,
        clientY: initRect.top + 12,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        clientX: initRect.left + 108,
        clientY: initRect.top + 12,
      }),
    );
    expect(onRescheduleInitiative).toHaveBeenCalledWith(
      expect.objectContaining({ id: CHECKOUT_INIT_ID }),
      "2026-12-17",
      "2027-01-22",
    );

    const savedInitiatives = sampleInitiatives.map((item) =>
      item.id === CHECKOUT_INIT_ID
        ? { ...item, startDate: "2026-12-17", targetDate: "2027-01-22" }
        : item,
    );
    await screen.rerender(<StatefulGantt initiatives={savedInitiatives} />);

    const externalServerUpdate = sampleInitiatives.map((item) =>
      item.id === CHECKOUT_INIT_ID
        ? { ...item, startDate: "2027-02-01", targetDate: "2027-02-10" }
        : item,
    );
    await screen.rerender(<StatefulGantt initiatives={externalServerUpdate} />);
    await expect
      .element(screen.getByTestId(`roadmap-initiative-bar-${CHECKOUT_INIT_ID}`))
      .toHaveAttribute("data-start-date", "2027-02-01");
    await expect
      .element(screen.getByTestId(`roadmap-initiative-bar-${CHECKOUT_INIT_ID}`))
      .toHaveAttribute("data-target-date", "2027-02-10");

    let resolveFirstCommit: ((ok: boolean) => void) | null = null;
    onRescheduleInitiative.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFirstCommit = resolve;
        }),
    );
    const raceBar = screen.getByTestId(`roadmap-initiative-bar-${CHECKOUT_INIT_ID}`).element();
    const raceRect = raceBar.getBoundingClientRect();
    raceBar.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        clientX: raceRect.left + 40,
        clientY: raceRect.top + 12,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        clientX: raceRect.left + 74,
        clientY: raceRect.top + 12,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        clientX: raceRect.left + 74,
        clientY: raceRect.top + 12,
      }),
    );
    await expect
      .element(screen.getByTestId(`roadmap-initiative-bar-${CHECKOUT_INIT_ID}`))
      .toHaveAttribute("data-start-date", "2027-02-02");

    let resolveSecondCommit: ((ok: boolean) => void) | null = null;
    onRescheduleInitiative.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSecondCommit = resolve;
        }),
    );
    const raceBar2 = screen.getByTestId(`roadmap-initiative-bar-${CHECKOUT_INIT_ID}`).element();
    const raceRect2 = raceBar2.getBoundingClientRect();
    raceBar2.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        clientX: raceRect2.left + 40,
        clientY: raceRect2.top + 12,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        clientX: raceRect2.left + 108,
        clientY: raceRect2.top + 12,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        clientX: raceRect2.left + 108,
        clientY: raceRect2.top + 12,
      }),
    );

    const firstCommitPromise = onRescheduleInitiative.mock.results.at(-2)?.value as
      | Promise<boolean>
      | undefined;
    const resolveFirst = resolveFirstCommit as ((ok: boolean) => void) | null;
    if (resolveFirst !== null) resolveFirst(false);
    await firstCommitPromise;
    await Promise.resolve();
    await expect
      .element(screen.getByTestId(`roadmap-initiative-bar-${CHECKOUT_INIT_ID}`))
      .toHaveAttribute("data-start-date", "2027-02-04");
    const resolveSecond = resolveSecondCommit as ((ok: boolean) => void) | null;
    if (resolveSecond !== null) resolveSecond(true);

    await screen.rerender(<StatefulGantt initiatives={sampleInitiatives} />);

    const scroller = screen.getByTestId("roadmap-gantt-scroll").element() as HTMLDivElement;
    const threadBar = screen.getByTestId(`roadmap-thread-bar-${THREAD_API}`).element();
    const barRect = threadBar.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    scroller.scrollLeft = Math.max(0, barRect.left - scrollerRect.left - 30);
    await vi.waitFor(() => {
      const stickyRow = screen.getByTestId(`roadmap-thread-row-${THREAD_API}`).element();
      const stickyLabelBtn = stickyRow.querySelector("button")!;
      const labelRect = stickyLabelBtn.getBoundingClientRect();
      const movedBarRect = screen
        .getByTestId(`roadmap-thread-bar-${THREAD_API}`)
        .element()
        .getBoundingClientRect();
      expect(movedBarRect.left).toBeLessThan(labelRect.right);
      expect(movedBarRect.right).toBeGreaterThan(labelRect.left);
      const hitX = Math.min(
        labelRect.right - 4,
        Math.max(labelRect.left + 8, movedBarRect.left + 4),
      );
      const hit = document.elementFromPoint(hitX, labelRect.top + labelRect.height / 2);
      expect(hit).not.toBeNull();
      expect(stickyLabelBtn.contains(hit)).toBe(true);
    });

    scroller.scrollLeft = 0;
    await vi.waitFor(() => {
      expect(scroller.scrollLeft).toBe(0);
    });

    {
      using _timers = fakeTimers();
      const threadBarForEsc = screen.getByTestId(`roadmap-thread-bar-${THREAD_API}`).element();
      const escRect = threadBarForEsc.getBoundingClientRect();
      threadBarForEsc.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          clientX: escRect.left + 20,
          clientY: escRect.top + 10,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: escRect.left + 88,
          clientY: escRect.top + 10,
        }),
      );
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      vi.advanceTimersByTime(40);
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          clientX: escRect.left + 88,
          clientY: escRect.top + 10,
        }),
      );
      (
        screen
          .getByRole("button", { name: "Open thread Payment Ledger API" })
          .element() as HTMLElement
      ).click();
      expect(onOpenThread).not.toHaveBeenCalled();
      vi.advanceTimersByTime(10);
    }

    onRescheduleThread.mockClear();
    const threadBarForScroll = screen.getByTestId(`roadmap-thread-bar-${THREAD_API}`).element();
    const scrollStartRect = threadBarForScroll.getBoundingClientRect();
    threadBarForScroll.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        clientX: scrollStartRect.left + 20,
        clientY: scrollStartRect.top + 10,
      }),
    );
    scroller.scrollLeft = 68;
    window.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        clientX: scrollStartRect.left + 20,
        clientY: scrollStartRect.top + 10,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        clientX: scrollStartRect.left + 20,
        clientY: scrollStartRect.top + 10,
      }),
    );
    expect(onRescheduleThread).toHaveBeenCalledWith(THREAD_API, "2026-12-18", "2026-12-30");

    const utcOverdueInit: ReadonlyArray<RoadmapInitiativeSummary> = [
      {
        ...sampleInitiatives[0]!,
        startDate: "2026-12-15",
        targetDate: "2026-12-25",
      },
      {
        ...sampleInitiatives[1]!,
        startDate: "2026-12-26",
        targetDate: "2027-01-10",
        slip: {
          atRisk: true,
          maxSlipDays: 1,
          blockingPredecessorIds: [FOUNDATION_INIT_ID],
          causes: [
            {
              predecessorId: FOUNDATION_INIT_ID,
              predecessorKind: "initiative",
              predecessorTitle: "Core Ledger Foundation",
              kind: "overdue_prerequisite",
              slipDays: 1,
              predecessorTargetDate: "2026-12-25",
            },
          ],
        },
        threads: [],
      },
    ];
    await screen.rerender(<StatefulGantt initiatives={utcOverdueInit} todayIso="2026-12-25" />);
    await expect
      .element(screen.getByTestId(`roadmap-slip-badge-${CHECKOUT_INIT_ID}`))
      .not.toBeInTheDocument();
  });

  it("avoids doubling unmanaged parent rollups on date-only edit, omits unchanged status when completing points, preserves existing schedule on Track progress, and supports Stop tracking", async () => {
    const envId = EnvironmentId.make("env-acme");
    const parentThread = ThreadId.make("thread-rollup-parent");
    const childThread = ThreadId.make("thread-rollup-child");
    const scheduledUnscored = ThreadId.make("thread-scheduled-unscored");
    const onUpdate = vi.fn(async () => true);

    const unmanagedParentRollup: ThreadProgressRollup = {
      threadId: parentThread,
      title: "Parent Feature",
      projectId: ProjectId.make("proj-acme"),
      parentThreadId: null,
      managed: false,
      hasScore: true,
      status: "in_progress",
      scoreLabel: "pts",
      ownPointsTotal: 0,
      ownPointsCompleted: 0,
      pointsTotal: 20,
      pointsCompleted: 10,
      percent: 50,
      checkpoints: [],
      checkpointsTotal: 0,
      checkpointsCompleted: 0,
      startDate: "2026-12-18",
      targetDate: "2026-12-30",
      dependsOnThreadIds: [],
      slip: null,
      updatedAt: "2026-12-25T12:00:00.000Z",
      childContributions: [
        {
          threadId: childThread,
          title: "Child Task",
          status: "in_progress",
          managed: true,
          ownPointsTotal: 20,
          ownPointsCompleted: 10,
          pointsTotal: 20,
          pointsCompleted: 10,
          percent: 50,
          scoreLabel: "pts",
          checkpointsTotal: 0,
          checkpointsCompleted: 0,
          descendantCount: 0,
        },
      ],
      initiativeIds: [],
    };

    await page.viewport(1280, 900);
    await using screen = await render(
      <ThreadProgressHeaderView
        environmentId={envId}
        threadId={parentThread}
        roadmapSupported
        canOperate
        rollup={unmanagedParentRollup}
        initiatives={[]}
        allInitiatives={sampleInitiatives}
        envThreads={[{ id: parentThread, title: "Parent Feature" }]}
        threadTitleById={new Map([[parentThread, "Parent Feature"]])}
        threadDependencyGraph={new Map()}
        onOpenThread={() => {}}
        onOpenRoadmap={() => {}}
        onUpdateThreadProgress={onUpdate}
        onAddCheckpoint={async () => true}
        onToggleCheckpoint={async () => true}
        onDeleteCheckpoint={async () => true}
        onSetInitiativeThreads={async () => true}
      />,
    );

    await screen.getByTestId("thread-header-progress-pill").click();
    await page.getByTestId("thread-progress-edit-toggle").click();
    await expect.element(page.getByLabelText("Completed")).toHaveValue(0);
    await expect.element(page.getByLabelText("Total")).toHaveValue(0);
    await expect.element(page.getByTestId("thread-progress-stop-tracking")).not.toBeInTheDocument();

    await userEvent.fill(page.getByLabelText("Target date"), "2027-01-05");
    await page.getByTestId("thread-progress-edit-save").click();
    expect(onUpdate).toHaveBeenCalledWith({
      threadId: parentThread,
      targetDate: "2027-01-05",
    });

    onUpdate.mockClear();
    const managedRollup: ThreadProgressRollup = {
      ...unmanagedParentRollup,
      managed: true,
      ownPointsTotal: 8,
      ownPointsCompleted: 3,
      pointsTotal: 8,
      pointsCompleted: 3,
      percent: 38,
      childContributions: [],
    };
    await screen.rerender(
      <ThreadProgressHeaderView
        environmentId={envId}
        threadId={parentThread}
        roadmapSupported
        canOperate
        rollup={managedRollup}
        initiatives={[]}
        allInitiatives={sampleInitiatives}
        envThreads={[{ id: parentThread, title: "Parent Feature" }]}
        threadTitleById={new Map([[parentThread, "Parent Feature"]])}
        threadDependencyGraph={new Map()}
        onOpenThread={() => {}}
        onOpenRoadmap={() => {}}
        onUpdateThreadProgress={onUpdate}
        onAddCheckpoint={async () => true}
        onToggleCheckpoint={async () => true}
        onDeleteCheckpoint={async () => true}
        onSetInitiativeThreads={async () => true}
      />,
    );

    await page.getByTestId("thread-progress-edit-toggle").click();
    await userEvent.clear(page.getByLabelText("Completed"));
    await userEvent.type(page.getByLabelText("Completed"), "8");
    await page.getByTestId("thread-progress-edit-save").click();
    expect(onUpdate).toHaveBeenCalledWith({
      threadId: parentThread,
      pointsTotal: 8,
      pointsCompleted: 8,
    });

    onUpdate.mockClear();
    await page.getByTestId("thread-progress-stop-tracking").click();
    expect(onUpdate).toHaveBeenCalledWith({
      threadId: parentThread,
      managed: false,
    });

    onUpdate.mockClear();
    const prescheduledUnscoredRollup: ThreadProgressRollup = {
      ...unmanagedParentRollup,
      threadId: scheduledUnscored,
      title: "Prescheduled Unscored",
      managed: false,
      hasScore: false,
      pointsTotal: 0,
      pointsCompleted: 0,
      percent: 0,
      startDate: "2027-01-05",
      targetDate: "2027-01-19",
      childContributions: [],
    };
    await screen.rerender(
      <ThreadProgressHeaderView
        environmentId={envId}
        threadId={scheduledUnscored}
        roadmapSupported
        canOperate
        rollup={prescheduledUnscoredRollup}
        initiatives={[]}
        allInitiatives={sampleInitiatives}
        envThreads={[{ id: scheduledUnscored, title: "Prescheduled Unscored" }]}
        threadTitleById={new Map([[scheduledUnscored, "Prescheduled Unscored"]])}
        threadDependencyGraph={new Map()}
        onOpenThread={() => {}}
        onOpenRoadmap={() => {}}
        onUpdateThreadProgress={onUpdate}
        onAddCheckpoint={async () => true}
        onToggleCheckpoint={async () => true}
        onDeleteCheckpoint={async () => true}
        onSetInitiativeThreads={async () => true}
      />,
    );

    await screen.getByTestId("thread-header-track-progress-button").click();
    await expect.element(page.getByLabelText("Start date")).toHaveValue("2027-01-05");
    await expect.element(page.getByLabelText("Target date")).toHaveValue("2027-01-19");
    await page.getByTestId("thread-progress-enable-button").click();
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: scheduledUnscored,
        managed: true,
        startDate: "2027-01-05",
        targetDate: "2027-01-19",
      }),
    );
  });
});
