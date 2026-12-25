import {
  modelEnvValue,
  usableModelEnv,
  type ModelEnv,
  type ProjectId,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as AppKeys from "../appKeys/AppKeys.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import { mayBeSignInName } from "./signInNames.ts";

export type ShellVariables = Readonly<Record<string, Redacted.Redacted<string>>>;

const NONE: ShellVariables = {};
const AN_AGENT_STARTS_WITHOUT_A_KEY_AFTER = "1 second";

export const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const projectFiles = yield* T3ProjectFileLoader.T3ProjectFileLoader;
  const appKeys = yield* AppKeys.AppKeys;

  const wantedBy = Effect.fn("ThreadModelEnv.wantedBy")(function* (
    projectId: ProjectId,
    folders: ReadonlyArray<string>,
  ) {
    const inSettings = yield* settings.getSettings.pipe(
      Effect.map((current) => current.projectSettingsOverrides[projectId]?.modelEnv),
      Effect.orElseSucceed(() => undefined),
    );
    if (inSettings !== undefined) return inSettings;
    for (const folder of new Set(folders)) {
      const inFile = Option.getOrUndefined(yield* projectFiles.load(folder))?.modelEnv;
      if (inFile !== undefined) return inFile;
    }
    return {} satisfies ModelEnv;
  });

  const forThread = Effect.fn("ThreadModelEnv.forThread")(function* (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly instanceId: ProviderInstanceId;
    readonly folders: ReadonlyArray<string>;
    readonly from: "this-machine" | "a-sandbox";
  }) {
    const wanted = yield* wantedBy(input.projectId, input.folders);
    const usable = Object.entries(usableModelEnv(wanted));
    if (usable.length < Object.keys(wanted).length)
      yield* Effect.logWarning("modelEnv has names or values T3 Code does not set", {
        projectId: input.projectId,
        names: Object.keys(wanted).filter((name) => !usable.some(([kept]) => kept === name)),
      });
    if (usable.length === 0) return NONE;
    const answered = yield* appKeys
      .forThread(input.threadId, input.instanceId)
      .pipe(Effect.timeoutOption(AN_AGENT_STARTS_WITHOUT_A_KEY_AFTER));
    if (Option.isNone(answered))
      yield* Effect.logWarning("The thread's app key took too long, so its shell starts without", {
        threadId: input.threadId,
      });
    const app = Option.getOrNull(answered);
    if (app === null) return NONE;
    const url = input.from === "a-sandbox" ? app.publicUrl : app.url;
    if (url === null) return NONE;
    const key = Redacted.value(app.key);
    return Object.fromEntries(
      usable.map(([name, value]) => [name, Redacted.make(modelEnvValue(value, { url, key }))]),
    ) satisfies ShellVariables;
  });

  return { forThread };
});

export function withoutNames(variables: ShellVariables, taken: Iterable<string>): ShellVariables {
  const names = new Set(Array.from(taken, (name) => name.toUpperCase()));
  return Object.fromEntries(
    Object.entries(variables).filter(([name]) => !names.has(name.toUpperCase())),
  );
}

export const withoutSignInNames = (variables: ShellVariables): ShellVariables =>
  Object.fromEntries(Object.entries(variables).filter(([name]) => !mayBeSignInName(name)));
