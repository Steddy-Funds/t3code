import { msg, mSource } from "gt-i18n";
import type {
  DesktopIdentityBridge,
  ProjectId,
  SignedStatement,
  Signer,
  SignResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface MessageSignOptions {
  readonly projectId?: ProjectId | undefined;
  readonly fingerprint?: string | undefined;
}

export type ActiveSigningKey =
  | {
      readonly is: "available";
      readonly signers: ReadonlyArray<Signer>;
      readonly fingerprint: string;
    }
  | {
      readonly is: "unavailable";
      readonly why: "client" | "no_key";
    }
  | {
      readonly is: "failed";
      readonly message: string;
    };

export class MessageSigner extends Context.Service<
  MessageSigner,
  {
    readonly resolveKey: (options?: MessageSignOptions) => Effect.Effect<ActiveSigningKey>;
    readonly sign: (
      statement: SignedStatement,
      text: string,
      options?: MessageSignOptions,
    ) => Effect.Effect<SignResult>;
  }
>()("@t3tools/client-runtime/platform/messageSigner") {}

export const unavailable = MessageSigner.of({
  resolveKey: Effect.fn("MessageSigner.resolveKey")(() =>
    Effect.succeed({ is: "unavailable", why: "client" } as const),
  ),
  sign: Effect.fn("MessageSigner.sign")(() =>
    Effect.succeed({ is: "unavailable", why: "client" } as const),
  ),
});

export const unavailableLayer = Layer.succeed(MessageSigner, unavailable);

function normalizeFingerprint(value: string): string {
  return value.trim().toUpperCase();
}

export function makeDesktopMessageSigner(bridge: DesktopIdentityBridge): MessageSigner["Service"] {
  return MessageSigner.of({
    resolveKey: Effect.fn("MessageSigner.desktop.resolveKey")(function* (
      options?: MessageSignOptions,
    ): Effect.fn.Return<ActiveSigningKey> {
      return yield* Effect.tryPromise({
        try: async (): Promise<ActiveSigningKey> => {
          const state = await bridge.getKeysState();
          if (!state.supported) {
            return { is: "unavailable", why: "client" };
          }
          if (options?.fingerprint !== undefined) {
            const target = normalizeFingerprint(options.fingerprint);
            const match = state.keys.find(
              (key) => normalizeFingerprint(key.fingerprint) === target,
            );
            if (match === undefined) {
              return {
                is: "failed",
                message: mSource(msg("The requested signing key was not found on this Mac.")),
              };
            }
            return {
              is: "available",
              signers: [`github:${match.github}` as Signer],
              fingerprint: match.fingerprint,
            };
          }
          if (state.keys.length === 0) {
            return { is: "unavailable", why: "no_key" };
          }
          const projectOverride =
            options?.projectId !== undefined
              ? state.projectKeyOverrides[options.projectId]
              : undefined;
          const targetFingerprint =
            projectOverride ?? state.defaultFingerprint ?? state.keys[0]?.fingerprint;
          const selected =
            targetFingerprint !== undefined
              ? (state.keys.find(
                  (key) =>
                    normalizeFingerprint(key.fingerprint) ===
                    normalizeFingerprint(targetFingerprint),
                ) ?? state.keys[0])
              : state.keys[0];
          if (selected === undefined) {
            return { is: "unavailable", why: "no_key" };
          }
          return {
            is: "available",
            signers: [`github:${selected.github}` as Signer],
            fingerprint: selected.fingerprint,
          };
        },
        catch: (error) =>
          error instanceof Error ? error.message : "Could not read Mac signing keys.",
      }).pipe(Effect.catch((message) => Effect.succeed({ is: "failed", message } as const)));
    }),

    sign: Effect.fn("MessageSigner.desktop.sign")(function* (
      statement: SignedStatement,
      text: string,
      options?: MessageSignOptions,
    ): Effect.fn.Return<SignResult> {
      return yield* Effect.tryPromise({
        try: () =>
          bridge.signMessage({
            statement,
            text,
            ...(options?.projectId !== undefined ? { projectId: options.projectId } : {}),
            ...(options?.fingerprint !== undefined ? { fingerprint: options.fingerprint } : {}),
          }),
        catch: (error) =>
          error instanceof Error ? error.message : "Could not sign the message on this Mac.",
      }).pipe(Effect.catch((message) => Effect.succeed({ is: "failed", message } as const)));
    }),
  });
}

export function desktopLayer(bridge: DesktopIdentityBridge): Layer.Layer<MessageSigner> {
  return Layer.succeed(MessageSigner, makeDesktopMessageSigner(bridge));
}
