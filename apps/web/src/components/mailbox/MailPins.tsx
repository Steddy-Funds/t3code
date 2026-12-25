import {
  type MailPicture,
  type MailPicturePlace,
  type MailPin,
  mailPinsOn,
  withMailCommentsBack,
  withMailPin,
  withoutMailComments,
} from "@t3tools/client-runtime/mail-pins";
import type {
  EnvironmentId,
  MailComment,
  MailFile,
  MailId,
  MailMessageView,
  MailReply,
} from "@t3tools/contracts";
import { plural, part, useGT } from "gt-react";
import { createContext, type ReactNode, use, useState } from "react";

import { cn } from "~/lib/utils";

import { MailPictureViewer } from "./MailPictureViewer";

export interface MailPins {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly open: (seq: number, file: string, pinId?: string) => void;
  readonly countOf: (
    seq: number,
    picture: MailPicture<MailFile>,
  ) => { readonly waiting: number; readonly sent: number };
  readonly save: (pin: MailPicturePlace & Omit<MailPin, "pin">) => void;
  readonly remove: (ids: ReadonlyArray<string>) => void;
  readonly putBack: (comments: ReadonlyArray<MailComment>) => void;
}

export interface OpenedMailPicture extends MailPicturePlace {
  readonly mailId: MailId;
  readonly opening: number;
  readonly pinId?: string | undefined;
}

const MailPinsContext = createContext<MailPins | null>(null);

export function useMailPins(): MailPins {
  const pins = use(MailPinsContext);
  if (pins === null) throw new Error("useMailPins needs a MailPinsProvider around it.");
  return pins;
}

/** @public */
export function MailPinsProvider({
  environmentId,
  mailId,
  messages,
  comments,
  onChange,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly onChange: (update: (reply: MailReply) => MailReply) => void;
  readonly children: ReactNode;
}) {
  const [opened, setOpened] = useState<OpenedMailPicture | null>(null);
  const pins: MailPins = {
    environmentId,
    mailId,
    messages,
    comments,
    open: (seq, file, pinId) =>
      setOpened((last) => ({ mailId, seq, file, pinId, opening: (last?.opening ?? 0) + 1 })),
    countOf: (seq, { file, mobile }) => {
      const sides = [file, ...(mobile === undefined ? [] : [mobile])].map(({ name }) =>
        mailPinsOn(messages, comments, { seq, file: name }),
      );
      return {
        waiting: sides.reduce((count, { waiting }) => count + waiting.length, 0),
        sent: sides.reduce((count, { sent }) => count + sent.length, 0),
      };
    },
    save: (pin) => onChange((reply) => withMailPin(messages, reply, pin)),
    remove: (ids) => onChange((reply) => withoutMailComments(messages, reply, ids)),
    putBack: (removed) => onChange((reply) => withMailCommentsBack(messages, reply, removed)),
  };
  return (
    <MailPinsContext value={pins}>
      {children}
      {opened?.mailId === mailId ? (
        <MailPictureViewer
          key={opened.opening}
          pins={pins}
          at={opened}
          onClosed={() => setOpened(null)}
        />
      ) : null}
    </MailPinsContext>
  );
}

/** @public */
export function MailPinCount({
  seq,
  picture,
}: {
  readonly seq: number;
  readonly picture: MailPicture<MailFile>;
}) {
  const gt = useGT();
  const { waiting, sent } = useMailPins().countOf(seq, picture);
  const count = waiting || sent;
  if (count === 0) return null;
  return (
    <span
      data-mail-pins={waiting > 0 ? "waiting" : "sent"}
      aria-label={gt`${plural({ count }, { one: part`${{ count }} comment`, other: part`${{ count }} comments` })}`}
      className={cn(
        "flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-2xs font-semibold tabular-nums shadow-sm",
        waiting > 0 ? "bg-primary text-primary-foreground" : "bg-muted-foreground text-background",
      )}
    >
      {count}
    </span>
  );
}
