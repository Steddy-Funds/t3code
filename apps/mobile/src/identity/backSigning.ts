import {
  backSignMessage,
  type BackSigningInput,
  type DisplayedMessage,
} from "@t3tools/client-runtime/back-signing";
import { findRosterKey } from "@t3tools/client-runtime/signed-message-ui";
import {
  EnvironmentId,
  type IdentityConfirmPayloadResult,
  type IdentityRosterSnapshot,
  ProjectId,
  type SignedStatement,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg, type M } from "gt-react-native";

import {
  activeMobileSigningKey,
  mobileSigningFailure,
  mobileSigningKeys,
  type MobileSigningKeyInfo,
  type MobileSigningKeys,
  type MobileSigningKeysState,
} from "./signingKeys";

export interface MobileBackSignTarget extends DisplayedMessage {
  readonly attachmentCount: number;
}

type SigningTarget = {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | undefined;
};

const decodeScopedProject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([EnvironmentId, ProjectId])),
);

export function needsSigningProject(state: MobileSigningKeysState, environmentId: EnvironmentId) {
  return Object.keys(state.projectKeyOverrides).some((project) => {
    const scope = decodeScopedProject(project);
    return Option.isNone(scope) || scope.value[0] === environmentId;
  });
}

export function isTrustedPersonKey(
  key: MobileSigningKeyInfo,
  roster: IdentityRosterSnapshot | null,
) {
  const trusted = findRosterKey(roster, key.fingerprint);
  return (
    trusted?.role === "person" &&
    trusted.removedAt === undefined &&
    trusted.github.some((handle) => handle.toLowerCase() === key.github.toLowerCase())
  );
}

export function trustedMobileSigningKey(
  state: MobileSigningKeysState | null,
  roster: IdentityRosterSnapshot | null,
  target: SigningTarget,
) {
  if (!state || (!target.projectId && needsSigningProject(state, target.environmentId)))
    return null;
  const key = activeMobileSigningKey(state, {
    environmentId: target.environmentId,
    projectId: target.projectId,
  });
  return key && isTrustedPersonKey(key, roster) ? key : null;
}

export async function confirmMobileMessage(
  input: MobileBackSignTarget &
    SigningTarget &
    Pick<BackSigningInput, "getConfirmPayload" | "confirmMessage"> & {
      readonly signal?: AbortSignal;
      readonly fingerprint: string;
      readonly preview: IdentityConfirmPayloadResult;
      readonly readRoster: (environmentId: EnvironmentId) => IdentityRosterSnapshot | null;
    },
  m: M = mSource,
  keys: Pick<MobileSigningKeys, "getKeysState" | "signMessage"> = mobileSigningKeys,
) {
  return backSignMessage(
    input,
    async (request) => {
      try {
        const state = await keys.getKeysState();
        if (input.signal?.aborted) return { ok: false, message: m(msg("Signing was canceled.")) };
        const key = trustedMobileSigningKey(state, input.readRoster(input.environmentId), input);
        if (!key || key.fingerprint !== input.fingerprint) {
          return {
            ok: false,
            message: m(msg("Check your signing key and this machine’s trusted keys in Identity.")),
          };
        }
        const statement: SignedStatement = {
          version: 1,
          signers: [`github:${key.github}`],
          to: { environmentId: request.environmentId, threadId: request.threadId },
          id: request.messageId,
          kind: request.kind,
          date: request.date,
          sent: request.sent,
          files: request.files,
          ...(request.contextSha256 ? { contextSha256: request.contextSha256 } : {}),
        };
        const signed = await keys.signMessage({
          environmentId: request.environmentId,
          projectId: input.projectId,
          fingerprint: key.fingerprint,
          statement,
          text: request.text,
        });
        if (input.signal?.aborted) return { ok: false, message: m(msg("Signing was canceled.")) };
        return signed.is === "signed"
          ? { ok: true, statement, armored: signed.armored }
          : {
              ok: false,
              message:
                signed.is === "failed" ? signed.message : mobileSigningFailure(signed).message,
            };
      } catch (error) {
        return { ok: false, message: mobileSigningFailure(error).message };
      }
    },
    m,
  );
}
