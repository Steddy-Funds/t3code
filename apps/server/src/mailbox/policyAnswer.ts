import type { MailAgentMessage, MailUserMessage, OpenMailQuestion } from "@t3tools/contracts";
import { replyForPolicyAgent } from "@t3tools/shared/mailReplySignedText";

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
