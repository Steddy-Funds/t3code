import {
  IdentityError,
  type EnvironmentId,
  type IdentityConfirmMessageInput,
  type IdentityConfirmPayloadInput,
  type IdentityConfirmPayloadResult,
  type ProjectId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import { mSource, msg, type M } from "gt-i18n";
import { validateConfirmPayload } from "./signedMessageUi.ts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "./state/runtime.ts";

export type DisplayedMessage = Parameters<typeof validateConfirmPayload>[0];

type Command<Input, Output> = (args: {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}) => Promise<AtomCommandResult<Output, unknown>>;

export interface BackSigningInput extends DisplayedMessage {
  readonly projectId?: ProjectId | null | undefined;
  readonly fingerprint?: string | undefined;
  readonly getConfirmPayload: Command<IdentityConfirmPayloadInput, IdentityConfirmPayloadResult>;
  readonly confirmMessage: Command<IdentityConfirmMessageInput, unknown>;
}

type SignStatement = (
  input: Omit<IdentityConfirmPayloadResult, "sentAt" | "contextSha256"> & {
    readonly contextSha256?: string;
    readonly kind: "confirm";
    readonly sent: string;
    readonly date: string;
    readonly projectId?: ProjectId | null;
    readonly fingerprint?: string;
  },
) => Promise<
  | ({ readonly ok: true } & Omit<IdentityConfirmMessageInput, "text">)
  | { readonly ok: false; readonly message: string }
>;

type BackSigningFailure = {
  readonly ok: false;
  readonly reason: "mismatch" | "stale" | "ineligible" | "prepare" | "sign" | "save";
  readonly message: string;
  readonly interrupted?: boolean;
};

const isIdentityError = Schema.is(IdentityError);

function commandFailure(
  result: Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>,
  stage: "prepare" | "save",
  m: M,
): BackSigningFailure {
  const error = squashAtomCommandFailure(result);
  const code = isIdentityError(error) ? error.code : null;
  return {
    ok: false,
    reason:
      code === "permission_denied" || code === "invalid_input"
        ? "ineligible"
        : code === "not_found" || code === "verification_failed"
          ? "stale"
          : stage,
    message:
      stage === "prepare"
        ? m(msg("Could not prepare message for signing."))
        : m(msg("Could not save signature on this server.")),
    interrupted: isAtomCommandInterrupted(result),
  };
}

export async function prepareBackSigning(
  input: DisplayedMessage & Pick<BackSigningInput, "getConfirmPayload">,
  m: M = mSource,
): Promise<
  { readonly ok: true; readonly payload: IdentityConfirmPayloadResult } | BackSigningFailure
> {
  const result = await input.getConfirmPayload({
    environmentId: input.environmentId,
    input: { threadId: input.threadId, messageId: input.messageId },
  });
  if (result._tag === "Failure") return commandFailure(result, "prepare", m);
  if (!validateConfirmPayload(input, result.value).ok) {
    return {
      ok: false,
      reason: "mismatch",
      message: m(
        msg(
          "The server returned a different message than the one on screen. Signing was cancelled.",
        ),
      ),
    };
  }
  return { ok: true, payload: result.value };
}

export async function backSignMessage(
  input: BackSigningInput & { readonly preview?: IdentityConfirmPayloadResult },
  signStatement: SignStatement,
  m: M = mSource,
): Promise<{ readonly ok: true } | BackSigningFailure> {
  const prepared = await prepareBackSigning(input, m);
  if (!prepared.ok) return prepared;
  const { payload } = prepared;
  const { preview } = input;
  if (
    preview &&
    (!validateConfirmPayload(input, preview).ok ||
      payload.contextSha256 !== preview.contextSha256 ||
      payload.files.length !== preview.files.length ||
      payload.files.some(
        (file, index) =>
          file.name !== preview.files[index]?.name || file.sha256 !== preview.files[index]?.sha256,
      ))
  ) {
    return {
      ok: false,
      reason: "stale",
      message: m(msg("This message changed. Refresh to review it again.")),
    };
  }

  const signed = await signStatement({
    environmentId: payload.environmentId,
    threadId: payload.threadId,
    messageId: payload.messageId,
    kind: "confirm",
    text: payload.text,
    sent: payload.sentAt,
    date: DateTime.formatIso(DateTime.nowUnsafe()),
    files: payload.files,
    ...(payload.contextSha256 ? { contextSha256: payload.contextSha256 } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.fingerprint !== undefined ? { fingerprint: input.fingerprint } : {}),
  }).catch((error: unknown) => ({
    ok: false as const,
    message: error instanceof Error ? error.message : m(msg("Could not sign this message.")),
  }));
  if (!signed.ok) return { ok: false, reason: "sign", message: signed.message };
  const result = await input.confirmMessage({
    environmentId: input.environmentId,
    input: { statement: signed.statement, armored: signed.armored, text: payload.text },
  });
  if (result._tag === "Failure") return commandFailure(result, "save", m);
  return { ok: true };
}
