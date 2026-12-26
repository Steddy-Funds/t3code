#!/usr/bin/env node
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Command, Flag } from "effect/cli";

import { type Machine, makeMachine } from "./machine.ts";
import { link } from "./mail.ts";
import { sendRichMails } from "./richMails.ts";
import { scenes } from "./scenes.ts";
import { sendWaitingMails } from "./waitingMails.ts";

type SceneName = keyof typeof scenes;
const sceneNames = Object.keys(scenes) as ReadonlyArray<SceneName>;

const gate = Effect.fn("mailboxGate.gate")(function* (flags: {
  readonly directory: Option.Option<string>;
  readonly scene: ReadonlyArray<SceneName>;
  readonly show: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const checkout = yield* path.fromFileUrl(new URL("../..", import.meta.url));
  const parent = Option.getOrElse(flags.directory, () => path.join(checkout, ".t3/mailbox-gate"));
  yield* fs.makeDirectory(parent, { recursive: true });
  const directory = yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: "run-" });
  const machine = (name: string, label: string) =>
    makeMachine({ name, label, checkout, directory });
  const linked = Effect.fnUntraced(function* (from: Machine, desk: Machine) {
    yield* link(from, desk);
    yield* from.updateSettings({ mailbox: { environmentId: desk.environmentId } });
    yield* Console.log(`linked ${from.name} to ${desk.name}, whose mailbox takes its mail`);
  });
  const [desk, laptop] = yield* Effect.all([machine("desk", "Desk"), machine("laptop", "Laptop")], {
    concurrency: "unbounded",
  });
  yield* linked(laptop, desk);
  const pair = { desk, laptop };

  if (flags.show) {
    const tablet = yield* machine("tablet", "Tablet");
    yield* linked(tablet, desk);
    yield* sendWaitingMails(pair);
    yield* sendRichMails({ ...pair, tablet });
    yield* Console.log(yield* desk.cli(["pair"]));
    yield* Console.log("The servers run until you stop this command.");
    return yield* Effect.never;
  }

  const names = flags.scene.length > 0 ? flags.scene : sceneNames;
  yield* Effect.forEach(
    names,
    (name) =>
      Effect.gen(function* () {
        yield* Console.log(`${name}: ${scenes[name].about}`);
        yield* scenes[name].play(pair);
      }),
    { discard: true },
  ).pipe(
    Effect.tapError(() =>
      Effect.forEach([desk, laptop], (machine) =>
        Effect.gen(function* () {
          yield* Console.error(`--- ${machine.name}\n${(yield* machine.log).slice(-2_500)}`);
          const prompts = (yield* machine.prompts).map(({ prompt }) => prompt.slice(-600));
          yield* Console.error(prompts.slice(-4).join("\n---\n"));
        }),
      ),
    ),
  );
  yield* Console.log(`the gate holds: ${names.join(", ")}`);
});

const mailboxGate = Command.make("mailbox-gate", {
  directory: Flag.String("directory").pipe(
    Flag.withDescription("Where the throwaway homes go. They hold gigabytes: never a tmpfs."),
    Flag.optional,
  ),
  scene: Flag.Literals("scene", sceneNames).pipe(
    Flag.withDescription("Only this scene. Give it again for more; without it, all of them."),
    Flag.atLeast(0),
  ),
  show: Flag.Boolean("show").pipe(
    Flag.withDescription("Send one mail of each shape and keep the servers up for a browser."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Sends mail between two linked servers, stopping each on the way."),
  Command.withHandler((flags) => Effect.scoped(gate(flags))),
);

Command.run(mailboxGate, { version: "0.0.0" }).pipe(
  Effect.provide(
    Layer.mergeAll(
      NodeServices.layer,
      NodeHttpClient.layerUndici,
      NodeSocket.layerWebSocketConstructor,
      NodeCrypto.layer,
    ),
  ),
  NodeRuntime.runMain,
);
