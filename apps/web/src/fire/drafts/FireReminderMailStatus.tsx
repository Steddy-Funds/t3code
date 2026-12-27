import type { MailAnswer, MailId, OpenMailQuestion } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckIcon, CircleAlertIcon, ClockIcon } from "lucide-react";
import { useFireEntries } from "../outbox";
import { resolveFireDeviceName } from "./device";
import { useFireReminderOutcome, type FireReminderOutcome } from "./outcomes";
import { parseFireReminderQuestionId } from "./schedule";

export function isFireReminderQuestion(questionId: string): boolean {
  return parseFireReminderQuestionId(questionId) !== null;
}

function staleReasonText(
  outcome: Extract<FireReminderOutcome, { readonly status: "stale" }>,
  device: string,
  gt: ReturnType<typeof useGT>,
): string {
  switch (outcome.reason) {
    case "edited":
      return outcome.choice === "Fire"
        ? gt`Left unsent: edited after this mail`
        : gt`Draft changed after this mail`;
    case "already_fired":
      return gt`Already fired`;
    case "deleted":
      return gt`Already deleted`;
    case "gone":
      return gt`Draft is no longer on ${{ device }}`;
    case "no_words":
      return gt`Left unsent: draft has no words`;
  }
}

export function FireReminderQuestionStatus({
  mailId,
  question,
  answer,
}: {
  readonly mailId: MailId;
  readonly question: OpenMailQuestion;
  readonly answer: MailAnswer;
}) {
  const gt = useGT();
  const parsed = parseFireReminderQuestionId(question.id);
  const outcome = useFireReminderOutcome(mailId, question.id);
  const entries = useFireEntries();
  if (!parsed) return null;

  const choice = "picked" in answer ? answer.picked[0] : undefined;
  const localDevice = resolveFireDeviceName();
  const isLocal = parsed.device === localDevice;

  if (outcome?.status === "stale") {
    return (
      <p
        data-fire-reminder-status="stale"
        className="mt-1.5 flex items-start gap-2 text-sm text-muted-foreground"
      >
        <span className="flex h-5 shrink-0 items-center">
          <CircleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
        </span>
        <span className="min-w-0 wrap-anywhere">{staleReasonText(outcome, parsed.device, gt)}</span>
      </p>
    );
  }

  if (outcome?.status === "fired") {
    const stillQueued =
      outcome.draftId !== undefined &&
      entries.some((entry) => entry.id === outcome.draftId && !entry.deletedAt);
    if (stillQueued) {
      return (
        <p
          data-fire-reminder-status="pending-fire"
          className="mt-1.5 flex items-start gap-2 text-sm text-muted-foreground"
        >
          <span className="flex h-5 shrink-0 items-center">
            <ClockIcon aria-hidden className="size-4" />
          </span>
          <span>{gt`Fires from ${{ device: parsed.device }}`}</span>
        </p>
      );
    }
    return (
      <p data-fire-reminder-status="fired" className="mt-1.5 flex items-start gap-2 text-sm">
        <span className="flex h-5 shrink-0 items-center">
          <CheckIcon aria-hidden className="size-4 text-primary" />
        </span>
        <span>{gt({ context: "fire reminder status" })`Fired`}</span>
      </p>
    );
  }

  if (outcome?.status === "opened") {
    return (
      <p data-fire-reminder-status="opened" className="mt-1.5 flex items-start gap-2 text-sm">
        <span className="flex h-5 shrink-0 items-center">
          <CheckIcon aria-hidden className="size-4 text-primary" />
        </span>
        <span>{gt({ context: "fire reminder status" })`Opened`}</span>
      </p>
    );
  }

  if (outcome?.status === "kept" || (!isLocal && choice === "Keep")) {
    return (
      <p data-fire-reminder-status="kept" className="mt-1.5 flex items-start gap-2 text-sm">
        <span className="flex h-5 shrink-0 items-center">
          <CheckIcon aria-hidden className="size-4 text-primary" />
        </span>
        <span>{gt({ context: "fire reminder status" })`Kept`}</span>
      </p>
    );
  }

  if (outcome?.status === "deleted" || (!isLocal && choice === "Delete")) {
    return (
      <p data-fire-reminder-status="deleted" className="mt-1.5 flex items-start gap-2 text-sm">
        <span className="flex h-5 shrink-0 items-center">
          <CheckIcon aria-hidden className="size-4 text-primary" />
        </span>
        <span>{gt({ context: "fire reminder status" })`Deleted`}</span>
      </p>
    );
  }

  if (choice === "Fire") {
    return (
      <p
        data-fire-reminder-status="pending-fire"
        className="mt-1.5 flex items-start gap-2 text-sm text-muted-foreground"
      >
        <span className="flex h-5 shrink-0 items-center">
          <ClockIcon aria-hidden className="size-4" />
        </span>
        <span>{gt`Fires from ${{ device: parsed.device }}`}</span>
      </p>
    );
  }

  if (choice === "Open") {
    return (
      <p
        data-fire-reminder-status="pending-open"
        className="mt-1.5 flex items-start gap-2 text-sm text-muted-foreground"
      >
        <span className="flex h-5 shrink-0 items-center">
          <ClockIcon aria-hidden className="size-4" />
        </span>
        <span>{gt`Opens on ${{ device: parsed.device }}`}</span>
      </p>
    );
  }

  if (choice === "Keep") {
    return (
      <p data-fire-reminder-status="kept" className="mt-1.5 flex items-start gap-2 text-sm">
        <span className="flex h-5 shrink-0 items-center">
          <CheckIcon aria-hidden className="size-4 text-primary" />
        </span>
        <span>{gt({ context: "fire reminder status" })`Kept`}</span>
      </p>
    );
  }

  if (choice === "Delete") {
    return (
      <p data-fire-reminder-status="deleted" className="mt-1.5 flex items-start gap-2 text-sm">
        <span className="flex h-5 shrink-0 items-center">
          <CheckIcon aria-hidden className="size-4 text-primary" />
        </span>
        <span>{gt({ context: "fire reminder status" })`Deleted`}</span>
      </p>
    );
  }

  return null;
}
