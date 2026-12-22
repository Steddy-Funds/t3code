import { EnvironmentId, PLAIN_PIN_TAG_DEFINITION, type PinTagDefinition } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { createPinClassStore, shownPinClasses } from "./pinClassStore";

const tag = (slug: string): PinTagDefinition => ({
  ...PLAIN_PIN_TAG_DEFINITION,
  slug,
  label: slug,
});
const machine = (id: string) => ({ environmentId: EnvironmentId.make(id), label: id });

function setup() {
  const registry = AtomRegistry.make();
  type Input = Parameters<typeof createPinClassStore>[0];
  const requests: Array<Parameters<Input["updateSettings"]>[0]> = [];
  const answers: Array<PromiseWithResolvers<{ failed: boolean; message: string | null }>> = [];
  const failures = Promise.withResolvers<ReadonlyArray<string>>();
  const locked = new Set<string>();
  const storedAtom = Atom.make([tag("pin")]).pipe(Atom.keepAlive);
  const store = createPinClassStore({
    registry,
    storedAtom: () => storedAtom,
    mayWrite: (environmentId) => !locked.has(environmentId),
    updateSettings: (request) => {
      requests.push(request);
      const answer = Promise.withResolvers<{ failed: boolean; message: string | null }>();
      answers.push(answer);
      return answer.promise;
    },
    onFailures: failures.resolve,
  });
  return {
    store,
    requests,
    answers,
    locked,
    failures: failures.promise,
    machineReports: (...slugs: string[]) => registry.set(storedAtom, slugs.map(tag)),
    shown: (id: string) =>
      shownPinClasses(
        registry.get(storedAtom),
        registry.get(store.pendingAtom).get(EnvironmentId.make(id)),
      ).map(({ slug }) => slug),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

it("saves the whole list as the pinTags setting to every machine, each edit on top of the last", () => {
  using app = setup();
  const machines = [machine("one"), machine("two")];
  app.store.edit(machines, (classes) => [...classes, tag("later")]);
  // The first save has no answer yet.
  app.store.edit(machines, (classes) => [...classes, tag("focus")]);
  const request = (environmentId: string, ...slugs: string[]) => ({
    environmentId,
    input: { patch: { pinTags: slugs.map(tag) } },
  });
  expect(app.requests).toEqual([
    request("one", "pin", "later"),
    request("two", "pin", "later"),
    request("one", "pin", "later", "focus"),
    request("two", "pin", "later", "focus"),
  ]);
});

it("sends nothing while one of the machines refuses this login", () => {
  using app = setup();
  app.locked.add("two");
  expect(app.store.edit([machine("one"), machine("two")], () => [tag("other")])).toBe(false);
  expect(app.requests).toEqual([]);
});

it("shows the stored list again on the machine whose save failed", async () => {
  using app = setup();
  app.store.edit([machine("one"), machine("two")], () => [tag("pin"), tag("later")]);
  expect(app.shown("two")).toEqual(["pin", "later"]);
  app.answers[0]!.resolve({ failed: false, message: null });
  app.answers[1]!.resolve({ failed: true, message: "No space left" });
  expect(await app.failures).toEqual(["two: No space left"]);
  expect(app.shown("one")).toEqual(["pin", "later"]);
  expect(app.shown("two")).toEqual(["pin"]);
});

it("does not bring back a class that another device deleted after the save", async () => {
  using app = setup();
  app.store.edit([machine("one")], (classes) => [...classes, tag("later")]);
  // The answer arrives before the machine reports the new list.
  app.answers[0]!.resolve({ failed: false, message: null });
  await vi.waitFor(() => expect(app.shown("one")).toEqual(["pin", "later"]));
  await Promise.resolve();
  app.machineReports("pin", "later");
  app.machineReports("pin");
  expect(app.shown("one")).toEqual(["pin"]);
  app.store.edit([machine("one")], (classes) => [...classes, tag("focus")]);
  expect(app.requests.at(-1)?.input.patch.pinTags.map(({ slug }) => slug)).toEqual([
    "pin",
    "focus",
  ]);
});
