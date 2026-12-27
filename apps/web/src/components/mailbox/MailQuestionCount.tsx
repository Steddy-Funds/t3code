import { picksTooFew } from "@t3tools/client-runtime/state/mailQuestions";
import { part, plural, useGT } from "gt-react";

import { Button } from "../ui/button";
import type { MailReplyControl } from "./useMailReply";

const MAIL_QUESTION = "data-mail-question";

export const mailQuestionAnchor = (questionId: string) => ({ [MAIL_QUESTION]: questionId });

const showMailQuestion = (questionId: string) =>
  document
    .querySelector(`[${MAIL_QUESTION}="${CSS.escape(questionId)}"]`)
    ?.scrollIntoView({ block: "center" });

export function MailQuestionCount({
  control: { answerableQuestions: questions, reply },
}: {
  control: MailReplyControl;
}) {
  const gt = useGT();
  const open = questions.filter((question) => {
    const answer = reply.answers[question.id];
    return answer === undefined || picksTooFew(question, answer);
  });
  const next = open[0] ?? questions[0];
  if (next === undefined) return null;
  const answered = questions.length - open.length;
  return (
    <div className="flex">
      <Button size="xs" variant="ghost" onClick={() => showMailQuestion(next.id)}>
        <span className="font-normal tabular-nums text-muted-foreground">
          {gt`${plural(
            { count: questions.length },
            {
              one: part`${{ answered }}/${{ count: questions.length }} question`,
              other: part`${{ answered }}/${{ count: questions.length }} questions`,
            },
          )}`}
        </span>
      </Button>
    </div>
  );
}
