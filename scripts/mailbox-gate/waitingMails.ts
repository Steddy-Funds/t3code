import type { MailKind } from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import sharp from "sharp";

import { GateError, type Machine } from "./machine.ts";
import { inQueue, type Pair, sendFromThread, settleThread } from "./mail.ts";

export const yesOrNo = (id: string, question: string) => ({
  id,
  header: id,
  question,
  options: [
    { label: "Yes", description: "It goes ahead tonight." },
    { label: "No", description: "It stays as it is." },
  ],
});

export const twoQuestions = {
  questions: [
    yesOrNo("Release", "Does v1.11.1 go to staging?"),
    yesOrNo("Backfill", "Does the backfill run after it?"),
  ],
  combined: [{ label: "Yes to both", answers: { Release: "Yes", Backfill: "Yes" } }],
};

export const oneQuestion = { questions: [yesOrNo("Release", "Does v1.11.1 go to staging?")] };

const SCREENS = [
  { name: "Today", shade: "#e4e4e7" },
  { name: "A", shade: "#c7d2fe" },
  { name: "B", shade: "#bbf7d0" },
];

export const drawPictures = Effect.fn("mailboxGate.drawPictures")(function* (machine: Machine) {
  const path = yield* Path.Path;
  return yield* Effect.forEach(SCREENS, ({ name, shade }, index) => {
    const file = path.join(machine.project, `screen-${index + 1}.png`);
    const drawing = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800">
        <rect width="1280" height="800" fill="${shade}"/>
        <rect x="80" y="80" width="1120" height="96" rx="12" fill="#ffffff"/>
        <rect x="${80 + index * 120}" y="240" width="560" height="440" rx="12" fill="#ffffff"/>
      </svg>`,
    );
    return Effect.tryPromise({
      try: () => sharp(drawing).png().toFile(file),
      catch: (cause) => new GateError({ message: `${file} can't be drawn`, cause }),
    }).pipe(Effect.as({ path: file, caption: `The button: ${name}`, group: "Screens" }));
  });
});

const MOVES = ["Workers", "Pages", "R2", "Queues", "D1", "Tunnels", "Access"];

const table = [
  "| Option | Cost a month | Moves |",
  "| --- | --- | --- |",
  ...MOVES.map((name, index) => `| ${name} | $${5 * (index + 1)} | ${index + 2} services |`),
].join("\n");

const pickOne = (id: string, question: string, labels: ReadonlyArray<string>) => ({
  id,
  header: id,
  question,
  options: labels.map((label) => ({ label, description: `${label}, and nothing else changes.` })),
});

export const threePicks = {
  title: "The reset, and the fixes after it",
  kind: "decision",
  body: [
    "## What went wrong",
    "",
    "The reset ended the old connection before the new one was there, so three accounts had none for a night. Nothing was lost: the import caught up at 06:00.",
    "",
    "| Account | Without a connection | Caught up |",
    "| --- | --- | --- |",
    "| North | 4 h 10 min | yes |",
    "| South | 3 h 55 min | yes |",
    "| West | 6 h 30 min | yes, by hand |",
    "",
    "## What can follow",
    "",
    "1. **The order.** The new connection comes first, and the old one ends after its first import.",
    "2. **The alert.** Today nobody hears about an account without a connection until the morning.",
    "3. **The contract.** A reset leaves the signed one as it is. It could be marked void, with a link to the new one.",
    "",
    "The first is written and its tests pass. The other two are an afternoon each.",
  ].join("\n"),
  questions: [
    pickOne("Order", "When does the new order go live?", ["Today", "With the next release"]),
    pickOne("Alert", "Who hears about an account without a connection?", [
      "Only me",
      "The whole team",
      "Nobody",
    ]),
    pickOne("Contract", "What happens to the signed contract?", ["Mark it void", "Leave it"]),
  ],
} as const;

const waitingMails = (
  pictures: Effect.Success<ReturnType<typeof drawPictures>>,
): ReadonlyArray<{ readonly title: string; readonly kind: MailKind } & Record<string, unknown>> => [
  {
    title: "Does v1.11.1 go to staging?",
    kind: "decision",
    body: "Twelve fixes, no migration. Every check is green.\n\n- the parser reads two more banks\n- uploads no longer stall",
    risk: "Staging is down for about a minute.",
    ...oneQuestion,
  },
  {
    title: "Two action items for Monday",
    kind: "today",
    body: "Both can start as soon as you say so.",
    ...twoQuestions,
  },
  {
    title: "Which button for file liens?",
    kind: "gallery",
    body: "Today's button beside the two drafts.",
    files: pictures,
    questions: [
      {
        id: "Button",
        header: "Button",
        question: "Which one do we build?",
        options: [
          { label: "A", description: "Blue, at the left." },
          { label: "B", description: "Green, at the right." },
          { label: "Neither", description: "Today's button stays." },
        ],
      },
    ],
  },
  {
    title: "How do you want skills designed?",
    kind: "decision",
    body: "Not urgent. A sentence each is enough.",
    questions: ["What makes one good?", "Which one do you like least?"].map((question, index) => ({
      id: `Skill ${index + 1}`,
      header: `Skill ${index + 1}`,
      question,
      options: [],
      allowCustomAnswer: true,
    })),
  },
  {
    title: "What moves to Cloudflare?",
    kind: "decision",
    body: `Seven parts could move.\n\n${table}`,
    questions: [
      {
        id: "Parts",
        header: "Parts",
        question: "Which of these move first?",
        multiSelect: true,
        options: MOVES.map((label) => ({ label, description: `${label} goes in January.` })),
      },
    ],
  },
  {
    title: "May I spend this?",
    kind: "money",
    body: "A paid run over the last 400 documents.",
    risk: "Without it the eval stops at half.",
    amount: "$12.40",
    questions: [yesOrNo("Paid run", "Does the run start?")],
  },
  {
    title: "The nightly import failed",
    kind: "went_wrong",
    body: "It stopped at 02:10 on a full disk. I made room and it runs again.",
    actions: [{ id: "alert", label: "Add the alert", says: "Alert me at 80 percent." }],
  },
  {
    title: "Call the bank back",
    kind: "reminder",
    body: "You asked to hear about this today.",
  },
];

export const sendWaitingMails = Effect.fn("mailboxGate.sendWaitingMails")(function* ({
  desk,
  laptop,
}: Pair) {
  const mails = waitingMails(yield* drawPictures(laptop));
  yield* Effect.forEach(
    mails,
    (mail) => sendFromThread(laptop, mail).pipe(Effect.andThen(inQueue(desk, mail.title))),
    { concurrency: 2, discard: true },
  );
  const { threadId } = yield* sendFromThread(laptop, threePicks);
  yield* inQueue(desk, threePicks.title);
  yield* settleThread(laptop, threadId);
  yield* Console.log(`  ok  ${mails.length + 1} shapes of mail are in the mailbox`);
});
