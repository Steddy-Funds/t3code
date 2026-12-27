import { type LocalMailDraft, mailDraftReply } from "@t3tools/client-runtime/state/mailReply";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { MailDetail, MailMessageId, MailReply } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { mailboxEnvironment } from "./mailboxState";
import {
  createMailDraftStore,
  type MailDraftSendState,
  StoredMailDraftSchema,
} from "./mailDraftCore";
import { createKeptPerMail, documentMailBacking, type MailRef } from "./mailStorage";

export type { MailDraftSendState, MailRef };

export const readLoadedMail = ({ environmentId, mailId }: MailRef): MailDetail | null =>
  Option.getOrNull(
    AsyncResult.value(
      appAtomRegistry.get(mailboxEnvironment.mail({ environmentId, input: { mailId } })),
    ),
  );

const store = createMailDraftStore({
  kept: createKeptPerMail(documentMailBacking("mailbox-drafts-v1.json"), StoredMailDraftSchema),
  readMail: readLoadedMail,
  saveDraft: async (ref, input) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      mailboxEnvironment.saveDraft,
      { environmentId: ref.environmentId, input: { mailId: ref.mailId, ...input } },
      { reportFailure: false, reportDefect: false },
    );
    return result._tag === "Success"
      ? { _tag: "Success", value: result.value }
      : { _tag: "Failure", error: squashAtomCommandFailure(result) };
  },
});

let hydrated = false;

export function installMailDraftPersistence(): () => void {
  if (!hydrated) {
    hydrated = true;
    void store.hydrate();
  }
  const subscription = AppState.addEventListener("change", (state) => {
    if (state !== "active") store.flushAllMailDrafts();
  });
  return () => {
    subscription.remove();
    store.dispose();
  };
}

export const saveMailDraft = (ref: MailRef): Promise<void> => store.saveMailDraft(ref);

export const awaitInFlightMailDraftSave = (ref: MailRef) => store.awaitInFlightMailDraftSave(ref);

export const mailDraftBasedOn = (ref: MailRef, mail?: MailDetail | null): string | null =>
  store.mailDraftBasedOn(ref, mail);

export const registerMailDraftEditor = (ref: MailRef, flush: () => void): (() => void) =>
  store.registerMailDraftEditor(ref, flush);

export const flushAllMailDrafts = (): void => store.flushAllMailDrafts();

export const changeMailDraft = (ref: MailRef, change: (reply: MailReply) => MailReply): boolean =>
  store.changeMailDraft(ref, change);

export const resumeMailDraft = (ref: MailRef): void => store.resumeMailDraft(ref);

export const readMailDraft = (ref: MailRef, mail?: MailDetail | null): MailReply =>
  store.readMailDraft(ref, mail);

export const clearSentMailDraft = (
  ref: MailRef,
  mail: MailDetail,
  sentReply?: MailReply,
  basedOn?: string | null,
): void => store.clearSentMailDraft(ref, mail, sentReply, basedOn);

export const setMailDraftSendState = (ref: MailRef, state: MailDraftSendState): void =>
  store.setSendState(ref, state);

export const putBackUndoneMail = (
  ref: MailRef,
  undone: { readonly messageId: MailMessageId; readonly reply: MailReply },
): void => store.putBackUndoneMail(ref, undone);

export function useIsMailDraftRestored(ref: MailRef): boolean {
  return useSyncExternalStore(
    store.subscribe,
    () => store.getLocal(ref)?.restored === true,
    () => false,
  );
}

export function useMailDraft(ref: MailRef, mail: MailDetail): MailReply {
  const local = useSyncExternalStore(
    store.subscribe,
    () => store.getLocal(ref),
    () => store.getLocal(ref),
  );
  return mailDraftReply(local, mail);
}

export function useLocalMailDrafts(): Readonly<Record<string, LocalMailDraft>> {
  return useSyncExternalStore(store.subscribe, store.getAllLocals, store.getAllLocals);
}
