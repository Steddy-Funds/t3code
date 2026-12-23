import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type HostedSite,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as HostedCommand from "../src/servedSites/HostedCommand.ts";
import * as Host from "../src/servedSites/ServedSitesHost.ts";
import * as Settings from "../src/serverSettings.ts";

/** The user's `servedSites.hostedCommand`, as `orch site t3-hook` is configured. */
export const HOSTED_PREFIX = ["orch", "site", "t3-hook"];

export const printed = (answer: unknown): Host.HookRun => ({
  _tag: "exited",
  code: 0,
  stdout: `${typeof answer === "string" ? answer : JSON.stringify(answer)}\n`,
  stderr: "",
});

export const refused = (stderr: string): Host.HookRun => ({
  _tag: "exited",
  code: 3,
  stdout: "",
  stderr: `${stderr}\n`,
});

export const hostedPage = (
  overrides: Partial<HostedSite> & Pick<HostedSite, "name" | "threadId">,
): HostedSite => ({
  kind: "page",
  url: `https://${overrides.name}.example.dev`,
  status: "live",
  ...overrides,
});

/** The real `HostedCommand`, with `run` in place of the process and a setting the test can change. */
export const make = Effect.fnUntraced(function* (options: {
  readonly prefix?: ReadonlyArray<string>;
  /** Gets the arguments after the prefix. */
  readonly run: (
    args: ReadonlyArray<string>,
    env: Readonly<Record<string, string>>,
  ) => Effect.Effect<Host.HookRun>;
}) {
  const settingsWith = (hostedCommand: ReadonlyArray<string>): ServerSettings => ({
    ...DEFAULT_SERVER_SETTINGS,
    servedSites: { publicExposeCommand: [], hostedCommand },
  });
  const settings = yield* Ref.make(settingsWith(options.prefix ?? HOSTED_PREFIX));
  const changes = yield* PubSub.unbounded<ServerSettings>();
  const layer = HostedCommand.layerWith.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Host.SiteHookRunner, {
          run: ({ argv, env }) => options.run(argv.slice(HOSTED_PREFIX.length), env),
        }),
        // The patch a client may send does not hold this setting; it comes from settings.json.
        Layer.succeed(Settings.ServerSettingsService, {
          getSettings: Ref.get(settings),
          subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
        } as unknown as Settings.ServerSettingsService["Service"]),
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:hosted")),
        } as ServerEnvironment.ServerEnvironment["Service"]),
        Layer.succeed(ServerConfig.ServerConfig, {
          baseDir: "/t3-base",
        } as ServerConfig.ServerConfig["Service"]),
      ),
    ),
  );
  const setPrefix = (hostedCommand: ReadonlyArray<string>) =>
    Ref.set(settings, settingsWith(hostedCommand)).pipe(
      Effect.andThen(PubSub.publish(changes, settingsWith(hostedCommand))),
      Effect.asVoid,
    );
  return { layer, setPrefix };
});
