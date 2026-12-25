import { ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { startOfferingAgentThread } from "./offeringAgentThread.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A thread its budget stopped with its agent stays in sight in the list, out of budget",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("Photo archive");
    const other = await t3.thread({ project, title: "Rename the albums", messages: ["Start"] });
    const stopped = await runPromise(
      startOfferingAgentThread({
        baseUrl: app.baseUrl ?? "",
        project,
        title: "Make the thumbnails",
        message: 'Have it done. [delegate "Work until you are stopped."]',
        waits: false,
      }),
    );
    await t3.open(stopped);
    await screen.getByText("An agent is on it.").waitFor({ timeout: 60_000 });
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["threadBudget.set"]({
          threadId: ThreadId.make(stopped.threadId),
          dueAt: DateTime.add(yield* DateTime.now, { seconds: 2 }),
        });
      }).pipe(Effect.scoped),
    );
    await screen
      .getByRole("group", { name: "Quick actions" })
      .getByRole("button", { name: /^Let it go on, to / })
      .waitFor({ timeout: 60_000 });

    await t3.open(other);
    await browser.locator(`[data-sidebar-row$=":${other.threadId}"]`).waitFor();
    await app.screenshot("list-with-the-stopped-thread");
    const row = browser.locator(`[data-sidebar-row$=":${stopped.threadId}"]`);
    await expect(row).toBeVisible();
    await expect(row).toContainText("Out of budget");
  },
);
