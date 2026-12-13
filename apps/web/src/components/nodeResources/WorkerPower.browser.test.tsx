import "~/index.css";
import type { NodePowerInput, NodePowerResult, NodePowerStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { WorkerPanel } from "./WorkerPower";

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
    await using screen = await render(<WorkerPanel status={fleet} run={run} />);
    await expect.element(screen.getByText("Waking")).toBeVisible();
    await expect.element(screen.getByText("Draining")).toBeVisible();
    expect(screen.getByRole("button").elements()).toHaveLength(3);
    await screen.getByRole("button", { name: "Wake" }).click();
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Hub heartbeat is stale.");
    expect(calls).toEqual([{ action: "wake", slot: "aws-w2" }]);
  });

  it("disables waking at the cap but still permits sleep", async () => {
    await using screen = await render(
      <WorkerPanel status={{ ...fleet, capped: true, spentUsd: 600 }} run={async () => null} />,
    );
    await expect
      .element(screen.getByRole("button", { name: "Monthly cap reached" }))
      .toBeDisabled();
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
    await using screen = await render(<WorkerPanel status={fleet} run={run} />);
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
    await using screen = await render(
      <WorkerPanel status={{ ...fleet, nodes: [node] }} run={async () => null} />,
    );
    await expect.element(screen.getByText("Drain failed: log sync timed out")).toBeVisible();
  });

  it("warns about an unavailable preview and lets the user stop a waking node", async () => {
    const calls: NodePowerInput[] = [];
    const run = async (input: NodePowerInput): Promise<NodePowerResult> => {
      calls.push(input);
      return input.action === "preview" ? { threadsUnavailable: true } : { ok: true };
    };
    await using screen = await render(<WorkerPanel status={fleet} run={run} />);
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
