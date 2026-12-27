import {
  backSignMessage,
  type BackSigningInput,
  type DisplayedMessage,
} from "@t3tools/client-runtime/back-signing";
import { findRosterKey } from "@t3tools/client-runtime/signed-message-ui";
import type {
  EnvironmentId,
  IdentityConfirmPayloadResult,
  IdentityRosterSnapshot,
  ProjectId,
  SignedStatement,
} from "@t3tools/contracts";
import { mSource, msg, type M } from "gt-react-native";

import {
  activeMobileSigningKey,
  mobileSigningFailure,
  mobileSigningKeys,
  type MobileSigningKeys,
  type MobileSigningKeysState,
} from "./signingKeys";

export interface MobileBackSignTarget extends DisplayedMessage {
  readonly attachmentCount: number;
}

type SigningTarget = { readonly environmentId: EnvironmentId; readonly projectId: ProjectId };

export function trustedMobileSigningKey(
  state: MobileSigningKeysState | null,
  roster: IdentityRosterSnapshot | null,
  target: SigningTarget,
) {
  const key = activeMobileSigningKey(state, {
    environmentId: target.environmentId,
    projectId: target.projectId,
  });
  if (!key) return null;
  const trusted = findRosterKey(roster, key.fingerprint);
  return trusted?.role === "person" &&
    trusted.removedAt === undefined &&
    trusted.github.some((handle) => handle.toLowerCase() === key.github.toLowerCase())
    ? key
    : null;
}

export async function confirmMobileMessage(
  input: MobileBackSignTarget &
    SigningTarget &
    Pick<BackSigningInput, "getConfirmPayload" | "confirmMessage"> & {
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
