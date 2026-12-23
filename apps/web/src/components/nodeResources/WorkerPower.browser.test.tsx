import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  type NodePowerInput,
  type NodePowerResult,
  type NodePowerStatus,
} from "@t3tools/contracts";
import {
  currentReplies,
  workerCondition,
  workerKey,
} from "@t3tools/client-runtime/state/machineResources";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { type Run, WorkerPanel } from "./WorkerPower";
import { WorkersMenu } from "./WorkersButton";

const HUB = EnvironmentId.make("hub");

/** A worker's last answer outlives its row, so each test takes a registry of its own. */
const panel = (status: NodePowerStatus, run: Run) => (
  <RegistryContext value={AtomRegistry.make()}>
    <WorkerPanel environmentId={HUB} status={status} run={run} />
  </RegistryContext>
);

const fleet = {
  nodes: [
    { slot: "aws-w1", state: "awake", held: false },
    { slot: "aws-w2", state: "asleep", held: false },
    { slot: "aws-w3", state: "waking", held: false },
    { slot: "aws-w4", state: "draining", held: false },
  ],
  capUsd: 600,
  spentUsd: 207.5,
  capped: false,
} as const satisfies NodePowerStatus;

describe("Worker power", () => {
  it("offers sleep while waking and surfaces a refused wake", async () => {
    const calls: NodePowerInput[] = [];
    const run = async (input: NodePowerInput) => {
      calls.push(input);
      return { error: "Hub heartbeat is stale." };
    };
    await using screen = await render(panel(fleet, run));
    await expect.element(screen.getByText("Waking")).toBeVisible();
    await expect.element(screen.getByText("Draining")).toBeVisible();
    expect(screen.getByRole("button").elements()).toHaveLength(3);
    await screen.getByRole("button", { name: "Wake" }).click();
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Hub heartbeat is stale.");
    expect(calls).toEqual([{ action: "wake", slot: "aws-w2" }]);
  });

  it("disables waking at the cap but still permits sleep", async () => {
    await using screen = await render(
      panel({ ...fleet, capped: true, spentUsd: 600 }, async () => null),
    );
    await expect.element(screen.getByText("Monthly cap reached")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Capped" })).toBeDisabled();
    await expect
      .element(
        screen.getByRole("region", { name: "aws-w1" }).getByRole("button", { name: "Sleep" }),
      )
      .toBeEnabled();
  });

  it("lists running threads before confirmation, cancels and checks again", async () => {
    const calls: NodePowerInput[] = [];
    const run = async (input: NodePowerInput): Promise<NodePowerResult> => {
      calls.push(input);
      return input.action === "preview" ? { threads: ["Review changes", "Build"] } : { ok: true };
    };
    await using screen = await render(panel(fleet, run));
    const sleep = screen
      .getByRole("region", { name: "aws-w1" })
      .getByRole("button", { name: "Sleep" });
    await sleep.click();
    await expect.element(screen.getByText("Sleeping stops these threads.")).toBeVisible();
    await expect.element(screen.getByText(/Review changes/)).toBeVisible();
    await expect.element(screen.getByText(/Build/)).toBeVisible();
    await screen.getByRole("button", { name: "Cancel" }).click();
    expect(calls).toEqual([{ action: "preview", slot: "aws-w1" }]);
    await sleep.click();
    await expect.element(screen.getByText("Sleep aws-w1?")).toBeVisible();
    await sleep.click();
    expect(calls.map((call) => call.action)).toEqual(["preview", "preview", "sleep"]);
  });

  it("reports a late error after the initiating client disconnects", async () => {
    const node = { ...fleet.nodes[0], note: "drain failed: log sync timed out" };
    await using screen = await render(panel({ ...fleet, nodes: [node] }, async () => null));
    await expect.element(screen.getByText("Drain failed: log sync timed out")).toBeVisible();
  });

  it("warns about an unavailable preview and lets the user stop a waking node", async () => {
    const calls: NodePowerInput[] = [];
    const run = async (input: NodePowerInput): Promise<NodePowerResult> => {
      calls.push(input);
      return input.action === "preview" ? { threadsUnavailable: true } : { ok: true };
    };
    await using screen = await render(panel(fleet, run));
    const sleep = screen
      .getByRole("region", { name: "aws-w3" })
      .getByRole("button", { name: "Sleep" });
    await sleep.click();
    await expect
      .element(screen.getByText("Couldn’t list threads. Sleeping stops any running threads."))
      .toBeVisible();
    expect(screen.getByText("No running threads").elements()).toHaveLength(0);
    expect(calls).toEqual([{ action: "preview", slot: "aws-w3" }]);
    await sleep.click();
    expect(calls[1]).toEqual({ action: "sleep", slot: "aws-w3" });
  });
});

describe("Workers button", () => {
  const menu = (status: NodePowerStatus, run: Run) => (
    <RegistryContext value={AtomRegistry.make()}>
      <WorkersMenu
        hubs={[{ environmentId: HUB, status }]}
        run={(_environmentId, input) => run(input)}
      />
    </RegistryContext>
  );

  it("says while closed that a drain failed and the cap is reached", async () => {
    const node = { ...fleet.nodes[3], note: "drain failed: host unreachable" };
    const status = { ...fleet, nodes: [node, fleet.nodes[0]], capped: true, spentUsd: 600 };
    await using screen = await render(menu(status, async () => null));
    const button = screen.getByRole("button");
    const text = button.element().textContent;
    expect(text).toMatch(/1 failed.*Cap reached/);
    // In full for a screen reader, which hears no colour.
    expect(text).toContain("Monthly cap reached. aws-w4: Drain failed: host unreachable");
    expect(screen.getByRole("region").elements()).toHaveLength(0);
  });

  it("lists the threads again under a confirm it kept while closed, and shows a refused action", async () => {
    const again = Promise.withResolvers<NodePowerResult>();
    const previews = [Promise.resolve({ threads: ["Review changes"] }), again.promise];
    const run = async (input: NodePowerInput): Promise<NodePowerResult> =>
      input.action === "preview" ? previews.shift()! : { error: "Hub heartbeat is stale." };
    await using screen = await render(menu(fleet, run));
    const button = screen.getByRole("button", { name: /^AWS/ });
    const worker = screen.getByRole("region", { name: "aws-w1" });
    await button.click();
    await worker.getByRole("button", { name: "Sleep" }).click();
    await expect.element(screen.getByText("Sleep aws-w1?")).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(worker.elements()).toHaveLength(0));
    // Closing put the focus back on the button.
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Review changes")).toBeVisible();
    const sleep = worker.getByRole("button", { name: "Sleep" });
    await expect.element(sleep).toBeDisabled();
    again.resolve({ threads: ["Started since"] });
    await expect.element(screen.getByText("Started since")).toBeVisible();

    await sleep.click();
    await vi.waitFor(() => expect(button.element().textContent).toContain("1 failed"));
    await worker.getByRole("button", { name: "Dismiss" }).click();
    await vi.waitFor(() => expect(button.element().textContent).not.toContain("failed"));
  });

  it("drops an answer once its worker changes, and keeps it while the hub is away", () => {
    const [awake, asleep] = fleet.nodes;
    const about = (node: (typeof fleet.nodes)[number]) => workerCondition(node, false);
    const replies = {
      [workerKey(HUB, awake.slot)]: {
        pending: false,
        result: { threads: [] },
        about: about(awake),
      },
      [workerKey(HUB, asleep.slot)]: {
        pending: false,
        result: { error: "Hub heartbeat is stale." },
        about: about(asleep),
      },
    };
    const seen = (nodes: NodePowerStatus) =>
      Object.keys(currentReplies(replies, [{ environmentId: HUB, status: nodes }]));
    expect(seen({ ...fleet, spentUsd: 300 })).toHaveLength(2);
    expect(currentReplies(replies, [])).toBe(replies);
    expect(seen({ ...fleet, nodes: [awake, { ...asleep, state: "awake" }] })).toEqual([
      workerKey(HUB, awake.slot),
    ]);
  });
});
