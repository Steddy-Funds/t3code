import type { MachineIndicator } from "@t3tools/client-runtime/state/machineIndicator";
import type { OrchestrationV2ThreadOpeningPrompt } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { mSource } from "gt-react-native";
import { expect, it } from "vite-plus/test";

import type { MenuPreviewContent } from "../../components/ui/menuPreview";
import { threadMenuPreview } from "./threadMenuPreview";

const CALM: MachineIndicator = {
  show: true,
  verdict: "ok",
  unreachable: false,
  lastSeen: null,
  reason: null,
};

function setup(answer: Effect.Effect<OrchestrationV2ThreadOpeningPrompt, string> | null) {
  const registry = AtomRegistry.make();
  const requests = { count: 0 };
  const machineAtom = Atom.make(CALM);
  const preview = threadMenuPreview({
    registry,
    thread: {
      title: "Fix login",
      createdAt: "2026-09-13T08:00:00.000Z",
      branch: null,
      pullRequests: [],
    },
    projectTitle: "t3code",
    machineLabel: "Laptop",
    pr: null,
    machineAtom,
    openingPromptAtom:
      answer &&
      Atom.make(
        Effect.suspend(() => {
          requests.count += 1;
          return answer;
        }),
      ),
    m: mSource,
  });
  const shown: MenuPreviewContent[] = [];
  return { registry, requests, machineAtom, preview, shown };
}

it("asks for the opening prompt only once the menu opens, with its room held until then", async () => {
  let reply: (value: OrchestrationV2ThreadOpeningPrompt) => void = () => {};
  const answer = new Promise<OrchestrationV2ThreadOpeningPrompt>((resolve) => {
    reply = resolve;
  });
  const { requests, preview, shown } = setup(Effect.promise(() => answer));

  // A press that never opens the menu stops here.
  expect(preview.initial().prompt).toEqual({ label: "Opening prompt" });
  expect(requests.count).toBe(0);

  const close = preview.watch((content) => shown.push(content));
  expect(requests.count).toBe(1);
  expect(shown.at(-1)?.prompt).toEqual({ label: "Opening prompt" });

  reply({ text: "Users can't sign in\n" });
  await expect
    .poll(() => shown.at(-1)?.prompt)
    .toEqual({ label: "Opening prompt", text: "Users can't sign in" });
  close();
});

it.each([
  ["offline or on a server without the method", null],
  ["when the thread has no prompt text", Effect.succeed({ text: null })],
  ["when the request fails", Effect.fail("gone")],
])("shows the rest of the preview without a prompt section %s", (_case, answer) => {
  const { machineAtom, registry, preview, shown } = setup(answer);
  const close = preview.watch((content) => shown.push(content));
  registry.set(machineAtom, {
    ...CALM,
    verdict: "stressed",
    reason: {
      rule: "load",
      value: 14.2,
      threshold: 8,
      heldForMs: 60_000,
    },
  });
  expect(shown.at(-1)).toEqual({
    title: "Fix login",
    lines: [
      { symbol: "calendar.badge.clock", text: expect.stringMatching(/^Started /) },
      { symbol: "folder", text: "t3code" },
      {
        symbol: "desktopcomputer",
        text: "Laptop",
        note: "load 14.2 / 8 per core",
        noteIsAlert: true,
      },
    ],
  });
  close();
});
