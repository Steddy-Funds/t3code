import { resolveCodexLaunchArgs } from "../provider/codexLaunchArgs.ts";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { parse, stringify } from "smol-toml";

import {
  codexSignInKey,
  harnessHome,
  HarnessRefused,
  isRefused,
  signsInElsewhere,
} from "./HarnessProfile.ts";

const RouteConfig = Schema.Struct({
  model_provider: Schema.optionalKey(Schema.NonEmptyString),
  openai_base_url: Schema.optionalKey(Schema.String),
  chatgpt_base_url: Schema.optionalKey(Schema.String),
  model_providers: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
  ),
});
const decodeRoute = Schema.decodeUnknownEffect(RouteConfig);

const Headers = Schema.optionalKey(Schema.Record(Schema.String, Schema.String));
const decodeTable = Schema.decodeUnknownEffect(
  Schema.Struct({
    env_key: Schema.optionalKey(Schema.String),
    experimental_bearer_token: Schema.optionalKey(Schema.String),
    http_headers: Headers,
    env_http_headers: Headers,
    requires_openai_auth: Schema.optionalKey(Schema.Boolean),
  }),
);

/** The variables Codex itself reads for a provider it has built in. */
const builtIn: Readonly<Record<string, ReadonlyArray<string>>> = {
  openai: ["OPENAI_ORGANIZATION", "OPENAI_PROJECT"],
  ollama: ["CODEX_OSS_BASE_URL", "CODEX_OSS_PORT"],
  lmstudio: ["CODEX_OSS_BASE_URL", "CODEX_OSS_PORT"],
};
const cloudProviders = ["amazon-bedrock", "gcp"];
const cloudSignIn = ["auth", "aws", "gateway_oauth", "credential_file"];

// Codex takes a value that is not TOML as plain text.
function overrideValue(raw: string): unknown {
  try {
    return parse(`value = ${raw}`).value;
  } catch {
    return raw.trim().replace(/^["']+|["']+$/g, "");
  }
}

function applyOverrides(config: Record<string, unknown>, launchArgs: string) {
  const args = tokenizeCliArgs(launchArgs);
  for (let index = 0; index < args.length; index++) {
    const inline = /^(?:--config=|-c=?)(.+)$/su.exec(args[index] ?? "")?.[1];
    const setting = inline ?? (/^(?:--config|-c)$/u.test(args[index] ?? "") ? args[++index] : "");
    if (!setting) continue;
    const [key = "", ...value] = setting.split("=");
    const path = key.trim().split(".");
    const last = path.pop() ?? "";
    let table = config;
    for (const part of path) {
      const next = Object.hasOwn(table, part) ? table[part] : undefined;
      table = table[part] = Predicate.isObject(next) ? { ...next } : {};
    }
    table[last] = overrideValue(value.join("="));
  }
}

const readRoute = Effect.fn("Compute.readRoute")(function* (
  fs: FileSystem.FileSystem,
  source: NodeJS.ProcessEnv,
  settings: { readonly homePath: string; readonly launchArgs: string },
) {
  const home = harnessHome("codex", source, settings.homePath);
  const text = yield* fs.readFileString(`${home}/config.toml`).pipe(
    Effect.catchIf(
      ({ reason }) => home !== undefined && reason._tag === "NotFound",
      () => Effect.succeed(""),
    ),
  );
  const config = yield* Effect.try({
    try: () => {
      const parsed: Record<string, unknown> = parse(text);
      applyOverrides(parsed, resolveCodexLaunchArgs(settings.launchArgs, source));
      return parsed;
    },
    catch: () => "invalid settings",
  });
  return yield* decodeRoute(config);
});

const isPlainName = (name: string) => /^[\w-]+$/u.test(name);

export const codexConfiguredProvider = Effect.fn("Compute.codexConfiguredProvider")(
  function* (...input: Parameters<typeof readRoute>) {
    const { model_provider, model_providers } = yield* readRoute(...input);
    return model_provider !== undefined &&
      isPlainName(model_provider) &&
      model_providers?.[model_provider] !== undefined
      ? model_provider
      : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

export const codexApiAddress = Effect.fn("Compute.codexApiAddress")(
  function* (...input: Parameters<typeof readRoute>) {
    const { model_provider, model_providers } = yield* readRoute(...input);
    if (model_provider === undefined || !isPlainName(model_provider)) return undefined;
    const table = model_providers?.[model_provider];
    return typeof table?.base_url === "string" && table.env_key === undefined
      ? table.base_url
      : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

export const codexGatewayAccess = Effect.fn("Compute.codexGatewayAccess")(
  function* (...input: Parameters<typeof readRoute>) {
    const [fs, source, { homePath }] = input;
    const { model_provider, model_providers } = yield* readRoute(...input);
    const table = model_provider === undefined ? undefined : model_providers?.[model_provider];
    if (typeof table?.base_url !== "string") return undefined;
    const { env_key, experimental_bearer_token, requires_openai_auth } = yield* decodeTable(table);
    const usesLoginFile = requires_openai_auth && !env_key && !experimental_bearer_token;
    const loginFile = `${harnessHome("codex", source, homePath)}/auth.json`;
    const configuredKey = env_key ? source[env_key] : experimental_bearer_token;
    const key = usesLoginFile ? codexSignInKey(yield* fs.readFileString(loginFile)) : configuredKey;
    return key?.trim() ? { url: table.base_url, key: Redacted.make(key) } : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

/**
 * Where this provider's Codex sends its model calls, and nothing else from its settings. An error
 * never carries its cause: a TOML error quotes the lines around it, which can hold a token.
 */
export const codexRoute = Effect.fn("Compute.codexRoute")(
  function* (
    fs: FileSystem.FileSystem,
    source: NodeJS.ProcessEnv,
    settings: { readonly homePath: string; readonly launchArgs: string },
  ) {
    const { model_providers, ...route } = yield* readRoute(fs, source, settings);
    const id = route.model_provider ?? "openai";
    const table = model_providers?.[id];
    if (cloudProviders.includes(id) || cloudSignIn.some((name) => table?.[name] !== undefined))
      return yield* signsInElsewhere("codex");
    if (!table && !Object.hasOwn(builtIn, id)) return yield* Effect.fail("unknown provider");
    const { env_key, env_http_headers = {}, ...rest } = yield* decodeTable(table ?? {});
    const headers = Object.keys({ ...rest.http_headers, ...env_http_headers });
    const ownSignIn =
      Boolean(env_key || rest.experimental_bearer_token) ||
      headers.some((name) => name.toLowerCase() === "authorization");
    return {
      config: stringify({ ...route, ...(table ? { model_providers: { [id]: table } } : {}) }),
      variables: [
        ...(builtIn[id] ?? []),
        ...(env_key ? [env_key] : []),
        ...Object.values(env_http_headers),
      ],
      needsLogin: id === "openai" || (rest.requires_openai_auth === true && !ownSignIn),
    };
  },
  Effect.mapError((cause) =>
    isRefused(cause)
      ? cause
      : new HarnessRefused({
          detail:
            "T3 Code couldn’t read where this Codex provider sends its model calls, so the sandbox thread can’t start. Check config.toml in its Codex folder and its launch arguments, then send your message again.",
        }),
  ),
);
