import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { isMessageSigningFailedError } from "@t3tools/client-runtime/operations";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";
import { useEnvironmentScope } from "../../state/session";
import { setComposerSigningNotice } from "../../state/signedMessages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { childThreadApprovalsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ApprovalText } from "./ApprovalText";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";

function ChildApproval({ entry }: { entry: ChildThreadApproval }) {
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const messages = useMessages();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signingFailure, setSigningFailure] = useState<{
    readonly requestId: RuntimeRequestId;
    readonly decision: ProviderApprovalDecision;
    readonly message: string;
    readonly canSendUnsigned: boolean;
  } | null>(null);
  const { approval } = entry;
  const submitDecision = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    sendUnsigned?: boolean,
  ) => {
    if (!canRespond || responding) return;
    setResponding(true);
    setError(null);
    setSigningFailure(null);
    setComposerSigningNotice(scopedThreadKey(entry.thread), null);
    const result = await respond({
      environmentId: entry.thread.environmentId,
      input: {
        threadId: entry.thread.threadId,
        requestId,
        decision,
        ...(entry.projectId === undefined ? {} : { projectId: entry.projectId }),
        approval: {
          requestKind: approval.requestKind,
          ...(approval.title === undefined ? {} : { title: approval.title }),
          ...(approval.detail === undefined ? {} : { prompt: approval.detail }),
          ...(approval.reason === undefined ? {} : { reason: approval.reason }),
          ...(approval.fullAccessOverride === undefined
            ? {}
            : { fullAccessOverride: approval.fullAccessOverride }),
          ...(approval.appName === undefined ? {} : { appName: approval.appName }),
          ...(approval.pushHooks === undefined ? {} : { pushHooks: approval.pushHooks }),
          ...(approval.options === undefined ? {} : { options: approval.options }),
        },
        ...(sendUnsigned === true ? { sendUnsigned: true } : {}),
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      if (isMessageSigningFailedError(failure)) {
        const signedMessagesOnly =
          appAtomRegistry.get(serverEnvironment.configValueAtom(entry.thread.environmentId))
            ?.settings.signedMessagesOnly === true;
        const isPlainStop = decision === "decline" || decision === "cancel";
        setSigningFailure({
          requestId,
          decision,
          message:
            errorDisplayMessage(failure, messages) ?? messages(msg("Could not sign this message.")),
          canSendUnsigned: !signedMessagesOnly || isPlainStop,
        });
      } else {
        setError(errorDisplayMessage(failure, messages) ?? gt`Failed to submit approval decision.`);
      }
    }
    setResponding(false);
    return result;
  };
  return (
    <section
      aria-label={gt`Approval from ${{ title: entry.title }}`}
      className="rounded-lg border border-border bg-background p-3 text-xs"
    >
      <p className="mb-2 font-medium">
        <T>
          Approval needed from <Var>{entry.title}</Var>
        </T>
      </p>
      {approval.pushHooks ? (
        <>
          <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
      {approval.responseCapability !== "live" ? (
        <p className="mt-2 text-warning">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </p>
      ) : null}
      {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
      {approval.fullAccessOverride ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          environmentId={entry.thread.environmentId}
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={(requestId, decision) => submitDecision(requestId, decision)}
        />
      </div>
      {signingFailure !== null ? (
        <div
          role="alert"
          className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-xs text-destructive"
        >
          <span className="min-w-0 flex-1 wrap-anywhere">{signingFailure.message}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="xs"
              variant="outline"
              disabled={responding}
              onClick={() => void submitDecision(signingFailure.requestId, signingFailure.decision)}
            >
              <T>Try again</T>
            </Button>
            {signingFailure.canSendUnsigned ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={responding}
                onClick={() =>
                  void submitDecision(signingFailure.requestId, signingFailure.decision, true)
                }
              >
                <T>Send unsigned</T>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {error !== null ? (
        <p role="alert" className="mt-2 text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function ChildThreadApprovals({ threadRef }: { threadRef: ScopedThreadRef | null }) {
  const approvals = useAtomValue(childThreadApprovalsAtom(threadRef));
  if (approvals.length === 0) return null;
  return (
    <div className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto">
      {approvals.map((entry) => (
        <ChildApproval
          key={JSON.stringify([
            entry.thread.environmentId,
            entry.thread.threadId,
            entry.approval.requestId,
          ])}
          entry={entry}
        />
      ))}
    </div>
  );
}
