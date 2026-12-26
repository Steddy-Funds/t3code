import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { MailThreadRef, MessageId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { useThreadShell } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";

import { requestThreadMessageJump } from "../chat/threadMessageJump";

export function useMailThread({ environmentId, threadId, title }: MailThreadRef) {
  const gt = useGT();
  const ref = scopeThreadRef(environmentId, threadId);
  const shell = useThreadShell(ref);
  const isInThisApp = useEnvironment(environmentId) !== null;
  return { ref, title: shell?.title ?? title ?? gt`Thread`, isInThisApp };
}

export function MailThreadLink({
  thread,
  messageId,
  className,
  children,
}: {
  thread: MailThreadRef;
  messageId?: MessageId;
  className?: string;
  children?: ReactNode;
}) {
  const { ref, title, isInThisApp } = useMailThread(thread);
  const content = children ?? title;
  return isInThisApp ? (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      className={className}
      onClick={() => {
        if (messageId !== undefined) requestThreadMessageJump(scopedThreadKey(ref), messageId);
      }}
    >
      {content}
    </Link>
  ) : (
    <span>{content}</span>
  );
}
