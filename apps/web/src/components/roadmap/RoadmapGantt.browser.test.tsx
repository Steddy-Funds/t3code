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

import { render } from "../../../test/render";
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
    await page.getByTestId("thread-progress-edit-save").click();
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: targetThread,
        managed: true,
        pointsTotal: 8,
        pointsCompleted: 3,
      }),
    );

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
});
