import {
  type MailPicturePlace,
  type MailPin,
  mailCommentPlace,
  type MailPinCounts,
  mailPinCounts,
  withMailCommentsBack,
  withMailPin,
  withoutMailComments,
} from "@t3tools/client-runtime/mail-pins";
import type { MailComment, MailId, MailMessageView, MailReply } from "@t3tools/contracts";
import { plural, part, useGT } from "gt-react";
import { createContext, type ReactNode, use, useState } from "react";

import { cn } from "~/lib/utils";

import type { MailRef } from "./mailDraft";
import { MailPinViewer } from "./MailPinViewer";

export interface MailPins {
  readonly mailRef: MailRef;
  readonly machine: string;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly canComment: boolean;
  readonly open: (seq: number, file: string, pinId?: string) => void;
  readonly countOf: (place: MailPicturePlace) => MailPinCounts;
  readonly save: (pin: MailPicturePlace & Omit<MailPin, "pin">) => void;
  readonly remove: (ids: ReadonlyArray<string>) => void;
  readonly putBack: (comments: ReadonlyArray<MailComment>) => boolean;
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

export function MailPinsProvider({
  mailRef,
  machine,
  messages,
  comments,
  canComment,
  onChange,
  children,
}: Pick<MailPins, "mailRef" | "machine" | "messages" | "comments" | "canComment"> & {
  readonly onChange: (update: (reply: MailReply) => MailReply) => boolean;
  readonly children: ReactNode;
}) {
  const [opened, setOpened] = useState<OpenedMailPicture | null>(null);
  const { mailId } = mailRef;
  if (opened !== null && opened.mailId !== mailId) setOpened(null);
  const pins: MailPins = {
    mailRef,
    machine,
    messages,
    comments,
    canComment,
    open: (seq, file, pinId) =>
      setOpened((last) => ({ mailId, seq, file, pinId, opening: (last?.opening ?? 0) + 1 })),
    countOf: mailPinCounts(messages, comments),
    save: (pin) => void onChange((reply) => withMailPin(messages, reply, pin)),
    remove: (ids) => void onChange((reply) => withoutMailComments(messages, reply, ids)),
    putBack: (removed) => onChange((reply) => withMailCommentsBack(messages, reply, removed)),
  };
  return (
    <MailPinsContext value={pins}>
      {children}
      {opened?.mailId === mailId ? (
        <MailPinViewer
          key={opened.opening}
          pins={pins}
          at={opened}
          onClosed={() => setOpened(null)}
        />
      ) : null}
    </MailPinsContext>
  );
}

export function useMailCommentPlaceName(comment: MailComment): string {
  const gt = useGT();
  const place = mailCommentPlace(useMailPins().messages, comment);
  if (place.on === "words") return place.title;
  const { position, title } = place;
  return place.side === "mobile"
    ? gt`${{ position }} · ${{ title }} (Mobile)`
    : gt`${{ position }} · ${{ title }}`;
}

export function MailCommentPlaceName({ comment }: { readonly comment: MailComment }) {
  const gt = useGT();
  const place = mailCommentPlace(useMailPins().messages, comment);
  if (place.on === "words") return <span className="truncate">{place.title}</span>;
  return (
    <span className="flex min-w-0 gap-1">
      <span className="truncate">
        {place.position} · {place.title}
      </span>
      {place.side === "mobile" ? <span className="shrink-0">({gt`Mobile`})</span> : null}
    </span>
  );
}

export function MailPinCount({ seq, file }: { readonly seq: number; readonly file: string }) {
  const gt = useGT();
  const { waiting, sent } = useMailPins().countOf({ seq, file });
  const count = waiting || sent;
  if (count === 0) return null;
  return (
    <span
      role="img"
      data-citation-exclude="true"
      data-mail-pins={waiting > 0 ? "waiting" : "sent"}
      aria-label={gt`${plural({ count }, { one: part`${{ count }} comment`, other: part`${{ count }} comments` })}`}
      className={cn(
        "pointer-events-none absolute end-1.5 top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-2xs font-semibold tabular-nums shadow-sm",
        waiting > 0 ? "bg-primary text-primary-foreground" : "bg-muted-foreground text-background",
      )}
    >
      {count}
    </span>
  );
}
