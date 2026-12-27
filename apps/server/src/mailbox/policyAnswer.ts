import type {
  MailAgentMessage,
  MailComment,
  MailReply,
  MailUserMessage,
  OpenMailQuestion,
} from "@t3tools/contracts";

export const saysNothing = ({ text, answers, comments, files }: MailReply) =>
  text.trim() === "" &&
  Object.keys(answers).length === 0 &&
  comments.length === 0 &&
  files.length === 0;

const isOn =
  (questionId: string) =>
  ({ on }: MailComment) =>
    on.what === "question" && on.question === questionId;

export const replyForSender = (reply: MailReply, questionId: string | null): MailReply | null => {
  if (questionId === null) return reply;
  const { [questionId]: _, ...answers } = reply.answers;
  const isOnQuestion = isOn(questionId);
  const rest: MailReply = {
    ...reply,
    answers,
    comments: reply.comments.filter((comment) => !isOnQuestion(comment)),
  };
  return saysNothing(rest) && rest.action === undefined ? null : rest;
};

export const replyForPolicyAgent = (reply: MailReply, questionId: string): MailReply | null => {
  const answer = reply.answers[questionId];
  const mine: MailReply = {
    text: "",
    answers: answer === undefined ? {} : { [questionId]: answer },
    comments: reply.comments.filter(isOn(questionId)),
    files: [],
  };
  return saysNothing(mine) ? null : mine;
};

export const talkWithPolicyAgent = (
  talk: ReadonlyArray<MailAgentMessage | MailUserMessage>,
  { id }: OpenMailQuestion,
): ReadonlyArray<MailAgentMessage | MailUserMessage> =>
  talk.flatMap((said): ReadonlyArray<MailAgentMessage | MailUserMessage> => {
    if (said.by === "user") {
      const reply = replyForPolicyAgent(said.reply, id);
      return reply === null ? [] : [{ ...said, reply }];
    }
    const { combined: _combined, actions: _actions, panel: _panel, ...rest } = said;
    return [
      { ...rest, questions: (said.questions ?? []).filter((question) => question.id === id) },
    ];
  });
