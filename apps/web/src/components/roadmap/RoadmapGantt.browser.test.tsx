import "~/index.css";
import {
  ProgressCheckpointId,
  ProjectId,
  RoadmapInitiativeId,
  ThreadId,
  type RoadmapInitiativeSummary,
} from "@t3tools/contracts";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { RoadmapGantt } from "./RoadmapGantt";
import { RoadmapInitiativeDialog } from "./RoadmapInitiativeDialog";

const INITIATIVE_ID = RoadmapInitiativeId.make("init-checkout");
const THREAD_API = ThreadId.make("thread-api");
const THREAD_WEB = ThreadId.make("thread-web");

const sampleInitiatives: ReadonlyArray<RoadmapInitiativeSummary> = [
  {
    id: INITIATIVE_ID,
    title: "Q1 Checkout Rewrite",
    description: "End-to-end payment modernization",
    startDate: "2026-12-15",
    targetDate: "2027-01-20",
    status: "active",
    scoreLabel: "pts",
    registeredThreadIds: [THREAD_API, THREAD_WEB],
    pointsTotal: 21,
    pointsCompleted: 13,
    percent: 62,
    checkpointsTotal: 3,
    checkpointsCompleted: 2,
    contributingThreadCount: 2,
    threads: [
      {
        threadId: THREAD_API,
        title: "Payment Ledger API",
        projectId: ProjectId.make("proj-acme"),
        parentThreadId: null,
        registeredDirectly: true,
        depth: 0,
        status: "completed",
        scoreLabel: "pts",
        pointsTotal: 8,
        pointsCompleted: 8,
        percent: 100,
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
            done: true,
            completedAt: "2026-12-24T00:00:00.000Z",
          },
        ],
        checkpointsTotal: 2,
        checkpointsCompleted: 2,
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
      },
    ],
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-25T12:00:00.000Z",
  },
];

function GanttHarness(props: {
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onDeleteInitiative?: (initiative: RoadmapInitiativeSummary) => void;
}) {
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<RoadmapInitiativeId>>(
    () => new Set(),
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);
  return (
    <div className="flex h-96 w-full flex-col">
      <RoadmapGantt
        initiatives={sampleInitiatives}
        todayIso="2026-12-25"
        zoom="weeks"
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
      />
    </div>
  );
}

describe("RoadmapGantt", () => {
  it("renders initiative progress, collapses nested threads, and opens threads on click", async () => {
    const onOpenThread = vi.fn();
    const onDeleteInitiative = vi.fn();
    await page.viewport(1280, 900);
    await using screen = await render(
      <GanttHarness onOpenThread={onOpenThread} onDeleteInitiative={onDeleteInitiative} />,
    );

    await expect
      .element(screen.getByTestId(`roadmap-initiative-bar-${INITIATIVE_ID}`))
      .toHaveTextContent("Q1 Checkout Rewrite62% · 13/21 pts");
    await expect.element(screen.getByTestId("roadmap-today-line")).toBeInTheDocument();
    await expect.element(screen.getByTestId("roadmap-shared-grid")).toBeInTheDocument();
    await expect
      .element(screen.getByTestId(`roadmap-thread-row-${THREAD_API}`))
      .toBeInTheDocument();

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

  it("validates fields and submits selected threads in RoadmapInitiativeDialog", async () => {
    const onSubmit = vi.fn();
    await page.viewport(1280, 900);
    await using _screen = await render(
      <RoadmapInitiativeDialog
        open
        onOpenChange={() => {}}
        initialInitiative={null}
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

    const titleInput = page.getByLabelText("Initiative title");
    await userEvent.type(titleInput, "Mobile Offline Sync");
    await page.getByText("Payment Ledger API").click();
    await page.getByRole("button", { name: "Create initiative", exact: true }).click();

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Mobile Offline Sync",
        registeredThreadIds: [THREAD_API],
      }),
    );
  });
});
