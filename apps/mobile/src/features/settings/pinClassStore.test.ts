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
  let listeners = 0;
  const subscribe: typeof registry.subscribe = registry.subscribe.bind(registry);
  const counted: typeof subscribe = (atom, onChange, options) => {
    const stop = subscribe(atom, onChange, options);
    listeners += 1;
    return () => {
      listeners -= 1;
      stop();
    };
  };
  Object.assign(registry, { subscribe: counted });
  type Input = Parameters<typeof createPinClassStore>[0];
  const requests: Array<Parameters<Input["updateSettings"]>[0]> = [];
  type Answer = Awaited<ReturnType<Input["updateSettings"]>>;
  const answers: Array<PromiseWithResolvers<Answer>> = [];
  const failures = Promise.withResolvers<ReadonlyArray<string>>();
  const locked = new Set<string>();
  const storedAtom = Atom.make([tag("pin")]).pipe(Atom.keepAlive);
  const connectionAtom = Atom.make<object | null>({}).pipe(Atom.keepAlive);
  const store = createPinClassStore({
    registry,
    storedAtom: () => storedAtom,
    connectionAtom: () => connectionAtom,
    mayWrite: (environmentId) => !locked.has(environmentId),
    updateSettings: (request) => {
      requests.push(request);
      const answer = Promise.withResolvers<Answer>();
      answers.push(answer);
      return answer.promise;
    },
    onFailures: failures.resolve,
  });
  const settled = async () => {
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  };
  return {
    store,
    listeners: () => listeners,
    pending: () => registry.get(store.pendingAtom).size,
    /** Saves this list from here, on top of whatever shows. */
    save: (...slugs: string[]) => store.edit([machine("one")], () => slugs.map(tag)),
    answer: async (index: number, answer: Partial<Answer> = {}) => {
      answers[index]!.resolve({ failed: false, message: null, ...answer });
      await settled();
    },
    /** A new connection, whose first list is this one when it differs from the last. */
    reconnect: (...slugs: string[]) => {
      registry.set(connectionAtom, null);
      registry.set(connectionAtom, {});
      if (slugs.length > 0) registry.set(storedAtom, slugs.map(tag));
    },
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

it("keeps a second quick edit when the report of the first arrives after its answer", async () => {
  using app = setup();
  app.save("pin", "first");
  app.save("pin", "first", "second");
  await app.answer(0);
  await app.answer(1);
  app.machineReports("pin", "first");
  expect(app.shown("one")).toEqual(["pin", "first", "second"]);

  app.store.edit([machine("one")], (classes) => [...classes, tag("third")]);
  expect(app.requests.at(-1)?.input.patch.pinTags.map(({ slug }) => slug)).toEqual([
    "pin",
    "first",
    "second",
    "third",
  ]);
  app.machineReports("pin", "first", "second");
  expect(app.shown("one")).toEqual(["pin", "first", "second", "third"]);
  await app.answer(2);
  expect(app.listeners()).toBe(1);
  app.machineReports("pin", "first", "second", "third");
  expect(app.pending()).toBe(0);
  expect(app.listeners()).toBe(0);
});

type App = ReturnType<typeof setup>;
/** After two quick edits, `first` then `second`: what happens, and what shows in the end. */
const orders: Record<string, [(app: App) => Promise<void>, ReadonlyArray<string>]> = {
  "both reports before the answers": [
    async (app) => {
      app.machineReports("first");
      await app.answer(0);
      app.machineReports("second");
      await app.answer(1);
    },
    ["second"],
  ],
  "the first report never seen": [
    async (app) => {
      await app.answer(0);
      await app.answer(1);
      app.machineReports("second");
    },
    ["second"],
  ],
  "another device between the two saves": [
    async (app) => {
      await app.answer(0);
      app.machineReports("first");
      app.machineReports("theirs");
      await app.answer(1);
      app.machineReports("second");
    },
    ["second"],
  ],
  "another device between the two saves, reported before the first answer": [
    async (app) => {
      app.machineReports("first");
      app.machineReports("theirs");
      await app.answer(0);
      await app.answer(1);
      expect(app.shown("one")).toEqual(["second"]);
      app.machineReports("second");
    },
    ["second"],
  ],
  "another device after both, before the last answer": [
    async (app) => {
      await app.answer(0);
      app.machineReports("first");
      app.machineReports("second");
      app.machineReports("theirs");
      await app.answer(1);
    },
    ["theirs"],
  ],
  "another device after both, whose list is all that is seen": [
    async (app) => {
      await app.answer(0);
      await app.answer(1);
      app.machineReports("theirs");
    },
    ["theirs"],
  ],
  "another device putting back the first edit": [
    async (app) => {
      await app.answer(0);
      await app.answer(1);
      app.machineReports("first");
      app.machineReports("second");
      app.machineReports("first");
    },
    ["first"],
  ],
  "another device putting back the list from before": [
    async (app) => {
      await app.answer(0);
      await app.answer(1);
      app.machineReports("first");
      app.machineReports("pin");
    },
    ["pin"],
  ],
  "the last save failing": [
    async (app) => {
      await app.answer(0);
      app.machineReports("first");
      await app.answer(1, { failed: true });
    },
    ["first"],
  ],
  "the last save failing before the first is reported": [
    async (app) => {
      await app.answer(0);
      await app.answer(1, { failed: true });
      expect(app.shown("one")).toEqual(["first"]);
      app.machineReports("first");
    },
    ["first"],
  ],
  "a new connection that brings the last save": [
    async (app) => {
      await app.answer(0);
      await app.answer(1);
      app.reconnect("second");
    },
    ["second"],
  ],
  "a new connection where another device undid both": [
    async (app) => {
      await app.answer(0);
      await app.answer(1);
      app.reconnect();
    },
    ["pin"],
  ],
};

it.each(Object.entries(orders))("ends on the machine's own list: %s", async (_name, [run, end]) => {
  using app = setup();
  app.save("first");
  app.save("second");
  expect(app.shown("one")).toEqual(["second"]);
  await run(app);
  expect(app.shown("one")).toEqual(end);
  expect(app.pending()).toBe(0);
  expect(app.listeners()).toBe(0);
});

it("waits for nothing after a save that leaves the machine's list as it was", async () => {
  using app = setup();
  app.save("pin");
  await app.answer(0);
  expect(app.listeners()).toBe(0);
  // The machine did not take the class, and says so only in its answer.
  app.save("pin", "unknown");
  await app.answer(1, { saved: [tag("pin")] });
  expect(app.shown("one")).toEqual(["pin"]);
  expect(app.listeners()).toBe(0);
});

it("stays on the list a quick change back left, while the change itself is still to be reported", async () => {
  using app = setup();
  app.save("first");
  app.save("pin");
  await app.answer(0);
  await app.answer(1);
  app.machineReports("first");
  expect(app.shown("one")).toEqual(["pin"]);
  app.machineReports("pin");
  expect(app.listeners()).toBe(0);
});
