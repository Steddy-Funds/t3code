/**
 * `servedSites.hostedCommand`: the command that publishes, lists and removes the user's hosted
 * pages, and says what was written on them. It prints one line of JSON and may be slow, missing or
 * wrong, so every answer is read here and nothing it does reaches the caller as a crash.
 */
import { ServedSiteError, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Settings from "../serverSettings.ts";
import { hookStderrTail } from "./rules.ts";
import * as Host from "./ServedSitesHost.ts";

const MAX_ANSWER_CHARS = 4 * 1024 * 1024;

export type HostedPrefix = ReadonlyArray<string>;

export interface HostedCall {
  readonly prefix: HostedPrefix;
  readonly args: readonly [action: string, ...rest: ReadonlyArray<string>];
  readonly timeout: Duration.Duration;
  /** The thread that asks. */
  readonly threadId?: ThreadId;
  /** The user asks, in a signed-in client. Without it an agent does, with its thread's rights. */
  readonly byUser?: boolean;
  readonly projectCwd?: string;
}

export class HostedCommand extends Context.Service<
  HostedCommand,
  {
    /** The configured argv prefix; empty when hosted pages are off. */
    readonly prefix: Effect.Effect<HostedPrefix>;
    /** `prefix`, then its new value after every change. */
    readonly prefixes: Stream.Stream<HostedPrefix>;
    /** Runs one action and decodes the JSON it prints; printing nothing counts as `null`. */
    readonly call: <S extends Schema.ConstraintDecoder<unknown>>(
      answer: S,
      input: HostedCall,
    ) => Effect.Effect<S["Type"], ServedSiteError>;
  }
>()("t3/servedSites/HostedCommand") {}

const samePrefix = (left: HostedPrefix, right: HostedPrefix) =>
  left.length === right.length && left.every((part, index) => part === right[index]);

const make = Effect.gen(function* () {
  const settings = yield* Settings.ServerSettingsService;
  const hook = yield* Host.SiteHookRunner;
  const config = yield* ServerConfig.ServerConfig;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;

  const prefix = settings.getSettings.pipe(
    Effect.map((current): HostedPrefix => current.servedSites.hostedCommand),
    Effect.orElseSucceed((): HostedPrefix => []),
  );

  return HostedCommand.of({
    prefix,
    prefixes: Stream.unwrap(
      Effect.gen(function* () {
        const changes = yield* settings.subscribeChanges;
        return Stream.concat(
          Stream.fromEffect(prefix),
          changes.pipe(Stream.map((current) => current.servedSites.hostedCommand)),
        );
      }),
    ).pipe(Stream.changesWith(samePrefix)),
    call: Effect.fn("HostedCommand.call")(function* (answer, input) {
      const [action] = input.args;
      const failed = (detail: string) =>
        new ServedSiteError({
          reason: "failed",
          detail: `Hosted pages: \`${action}\` ${detail}`,
        });
      const run = yield* hook.run({
        argv: [...input.prefix, ...input.args],
        env: {
          T3CODE_HOME: config.baseDir,
          T3_ENVIRONMENT_ID: environmentId,
          // Always set, so none of these is inherited from whoever started this server.
          T3_SITE_THREAD_ID: input.threadId,
          T3_SITE_BY: input.byUser === true ? "user" : undefined,
          T3_SITE_PROJECT_CWD: input.projectCwd,
        },
        cwd: config.baseDir,
        timeout: input.timeout,
        maxOutputChars: MAX_ANSWER_CHARS,
      });
      switch (run._tag) {
        case "timed-out":
          return yield* failed("timed out.");
        case "output-too-long":
          return yield* failed("printed too much.");
        case "spawn-failed":
          return yield* failed(`could not run: ${run.detail}`);
        case "exited": {
          const stderr = hookStderrTail(run.stderr);
          if (run.code === 3) {
            return yield* new ServedSiteError({
              reason: "invalid",
              detail: stderr === "" ? `Hosted pages: \`${action}\` was refused.` : stderr,
            });
          }
          if (run.code !== 0) {
            return yield* failed(`exited ${run.code}${stderr === "" ? "." : `: ${stderr}`}`);
          }
          return yield* Schema.decodeEffect(Schema.fromJsonString(answer))(
            run.stdout.trim() || "null",
          ).pipe(
            // The schema error quotes the answer, which can hold what somebody wrote on a page.
            Effect.mapError(() => failed("did not print the expected JSON.")),
          );
        }
      }
    }),
  });
});

export const layerWith = Layer.effect(HostedCommand, make);

export const layer = layerWith.pipe(Layer.provide(Host.layerHookRunner));
