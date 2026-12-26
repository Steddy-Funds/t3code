import * as Schema from "effect/Schema";

export interface MailReplyWords {
  readonly answers: ReadonlyArray<{ readonly question: string; readonly answer: string }>;
  readonly strayComments: ReadonlyArray<{ readonly about: string; readonly text: string }>;
  readonly typed: string;
}

const NAMED = /"(?:[^"\\]|\\.)*"/u.source;
const PICKED = new RegExp(
  `^- (?<question>${NAMED}): (?<answer>none of these|${NAMED}(?:, ${NAMED})*)$`,
  "u",
);
const TYPED = new RegExp(`^- (?<question>${NAMED}), in their own words:$`, "u");
const STRAY_COMMENT = /^- On something in (?<about>message \d+) that isn't there any more:$/u;
const QUOTED = /^ {2}> ?/u;

const unquoted = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.String));

const sectionOf = (fromT3: string, title: string) =>
  fromT3
    .split("\n\n")
    .find((part) => part.startsWith(`${title}\n`))
    ?.split("\n")
    .slice(1) ?? [];

const quotedAfter = (lines: ReadonlyArray<string>, index: number) => {
  const following = lines.slice(index + 1);
  const end = following.findIndex((line) => !QUOTED.test(line));
  return following
    .slice(0, end === -1 ? undefined : end)
    .map((line) => line.replace(QUOTED, ""))
    .join("\n");
};

export const mailReplyWords = (text: string, typedLength: number): MailReplyWords => {
  const fromT3 = text.slice(0, text.length - typedLength);
  const answers = sectionOf(fromT3, "Their answers:");
  const comments = sectionOf(fromT3, "Their comments:");
  return {
    answers: answers.flatMap((line, index) => {
      const { question, answer = quotedAfter(answers, index) } =
        (PICKED.exec(line) ?? TYPED.exec(line))?.groups ?? {};
      return question === undefined ? [] : [{ question: unquoted(question), answer }];
    }),
    strayComments: comments.flatMap((line, index) => {
      const about = STRAY_COMMENT.exec(line)?.groups?.about;
      return about === undefined ? [] : [{ about, text: quotedAfter(comments, index) }];
    }),
    typed: text.slice(text.length - typedLength),
  };
};
