import { type MailId, ThreadId } from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { type Machine, until } from "./machine.ts";
import {
  callFrom,
  check,
  inQueue,
  type Pair,
  read,
  reply,
  saysInThread,
  Screened,
  sendFromThread,
  SentMail,
  untilUndoIsOver,
} from "./mail.ts";
import { drawPictures } from "./waitingMails.ts";

interface Machines extends Pair {
  readonly tablet: Machine;
}

const plainYesOrNo = (id: string, question: string) => ({
  id,
  header: id,
  question,
  options: [{ label: "Yes" }, { label: "No" }],
});

const yesOrNo = (id: string, question: string, yes: string, no: string) => ({
  id,
  header: id,
  question,
  options: [
    { label: "Yes", description: yes },
    { label: "No", description: no },
  ],
});

const longMail = {
  title: "receipts-import: duplicate rows after consumer rebalance",
  kind: "went_wrong",
  body: [
    "## Timeline",
    "",
    "- 02:14 the consumer group rebalanced while a batch of 214 receipts was half written",
    "- 02:15 the new consumer started from the last committed offset and wrote the whole batch again",
    "- 06:40 Harbor Lane Bakery saw two receipts for one order and wrote to support",
    "- 07:05 I stopped the import and compared the table with the source files",
    "",
    "## What I did",
    "",
    "The import has been paused since 07:05. I marked the 214 second copies as duplicates, so they no longer show in the app or in any export. No row was deleted. The daily totals of Harbor Lane Bakery, Pinewood Books and Blue Kettle Tea match their source files again.",
    "",
    "## Root cause",
    "",
    "The offset is committed after the batch, in a transaction of its own. A rebalance between the two leaves the rows written and the offset behind, so the next consumer repeats the batch. Nothing in the table forbids the same receipt twice, because the unique index covers the row's own id and not the receipt number.",
    "",
    "| Customer | Receipts | Second copies |",
    "| --- | --- | --- |",
    "| Harbor Lane Bakery | 1,920 | 131 |",
    "| Pinewood Books | 744 | 58 |",
    "| Blue Kettle Tea | 310 | 25 |",
    "",
    "## Lasting fix",
    "",
    "1. The offset is written in the same transaction as the rows.",
    "2. A unique index on customer and receipt number makes a second copy impossible.",
    "3. An alert fires when an import writes more rows than its file has.",
    "",
    "The first two are on a branch with tests that repeat the rebalance. The third is an hour of work. The index takes about four minutes to build, and imports wait for that long.",
  ].join("\n"),
  risk: "Imports wait for about four minutes.",
  questions: [
    yesOrNo(
      "Fix",
      "Does the lasting fix go out tonight?",
      "Imports wait for four minutes.",
      "The import stays paused.",
    ),
  ],
};

const longMailInShort = {
  title: "Some receipts were imported twice last night",
  message: [
    "**214 receipts** showed up twice for three customers. One of them, Harbor Lane Bakery, noticed.",
    "",
    "- **Now:** the second copies are hidden, nothing was deleted, and the import is paused.",
    "- **Why:** the import lost its place halfway through a batch and wrote that batch again.",
    "- **Lasting fix:** the database refuses a second copy, and an alert tells us if one is tried.",
  ].join("\n"),
};

const MOVING_PLAN = `# Moving the shop to the new address

The new shop opens on 2 February. This plan keeps the old one open until the evening before.

## What moves when

| Week | What moves | Who | Shop closed |
| --- | --- | --- | --- |
| 1 | Books in the cellar | Two of us | No |
| 2 | Shelves of the back room | The carpenter | No |
| 3 | Tills and the network | Pinewood's own IT | Half a day |
| 4 | Everything else | The movers | One day |

## The cellar first

The cellar holds about 3,000 books that nobody buys in January. They go first, so the shop has room to pack.

### Boxes

Every box gets a number and the shelf it goes to. The list is shared, so anyone can find a book during the move.

### Damp

The new cellar was wet two winters ago. The landlord had it sealed, and a meter has read **48 percent** since October.

## The tills

Both tills run side by side for three days. If the new one fails, the old one takes over within a minute.

1. The new network goes in on Monday.
2. The new till starts on Tuesday, with the old one beside it.
3. The old till leaves on Friday.

## What can go wrong

- **The carpenter is late.** The back room can wait a week without moving the opening.
- **The movers can't park.** The town gives a permit in five days, so we ask in week 2.

## What I need from you

A yes to the order of the four weeks. The rest I can arrange myself.
`;

const PACKING_LIST = `# Packing list

## Before the movers come

- [x] Boxes and tape
- [x] Labels with numbers
- [ ] Permit for the parking place
- [ ] Keys of the new cellar

## On the day

- [ ] Old till switched off
- [ ] Sign on the door
`;

const ROLLOUT = `# Rollout of the new checkout

## First day

One customer in ten gets the new checkout. Orders and complaints are compared with the day before.

## First week

| Day | Share | Goes on when |
| --- | --- | --- |
| Monday | 10% | Nobody is stuck at payment |
| Wednesday | 50% | Orders stay level |
| Friday | 100% | Support is quiet |

## Way back

One switch brings the old checkout back, and carts keep what is in them.
`;

const documentsMail = Effect.fn("mailboxGate.documentsMail")(function* (machine: Machine) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const plan = path.join(machine.project, "moving-plan.md");
  const list = path.join(machine.project, "packing-list.md");
  yield* fs.writeFileString(plan, MOVING_PLAN);
  yield* fs.writeFileString(list, PACKING_LIST);
  return {
    title: "The plan for the move is ready",
    kind: "today",
    body: "Four weeks, and the shop is closed for a day and a half in total. The packing list is beside it.",
    files: [{ path: plan }, { path: list }],
    documents: [
      { title: "Moving plan", file: "moving-plan.md" },
      { title: "Packing list", file: "packing-list.md" },
    ],
    questions: [
      yesOrNo(
        "Order",
        "Is the order of the four weeks right?",
        "The cellar starts on Monday.",
        "Tell me what comes first.",
      ),
    ],
  };
});

const cardsMail = Effect.fn("mailboxGate.cardsMail")(function* (
  machine: Machine,
  pictures: Effect.Success<ReturnType<typeof drawPictures>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rollout = path.join(machine.project, "rollout.md");
  yield* fs.writeFileString(rollout, ROLLOUT);
  return {
    title: "The new checkout is ready to look at",
    kind: "today",
    body: [
      "It has one page in place of three, and carts keep what is in them.",
      "",
      "- **How it looks:** [three screens](card:screens), and the [pay button before and after](card:button)",
      "- **Whether it works:** [the test orders](card:orders), with one that needs a look",
      "- **How it goes out:** [the rollout](card:rollout), a tenth of the customers first",
    ].join("\n"),
    files: [...pictures.map(({ path }) => ({ path })), { path: rollout }],
    cards: {
      screens: {
        title: "Three screens",
        preview: { show: "pictures", pictures: ["screen-1.png", "screen-2.png", "screen-3.png"] },
        full: { preset: "gallery", pictures: ["screen-1.png", "screen-2.png", "screen-3.png"] },
      },
      button: {
        title: "The pay button",
        preview: { show: "pictures", pictures: ["screen-1.png", "screen-2.png"] },
        full: {
          preset: "before_after",
          pairs: [
            { title: "Desktop", before: "screen-1.png", after: "screen-2.png" },
            { title: "With a voucher", before: "screen-1.png", after: "screen-3.png" },
          ],
        },
      },
      orders: {
        title: "Test orders",
        preview: {
          show: "bullets",
          badge: "3 of 5 passed",
          bullets: ["Card and voucher go through", "A refund takes 9 seconds"],
        },
        full: {
          preset: "results",
          rows: [
            { id: "card", title: "Pay by card", state: "passed", group: "Payment" },
            { id: "voucher", title: "Pay with a voucher", state: "passed", group: "Payment" },
            {
              id: "refund",
              title: "Refund an order",
              state: "warning",
              group: "Payment",
              note: "9 seconds, 3 are normal",
              detail: "The bank's test system was slow. It was **2 seconds** on the second try.",
            },
            {
              id: "address",
              title: "Order to a second address",
              state: "failed",
              group: "Delivery",
              note: "The first address is kept",
              detail: "Change the address after choosing a delivery day, and the old one stays.",
            },
            { id: "pickup", title: "Pick up in the shop", state: "passed", group: "Delivery" },
          ],
        },
      },
      rollout: {
        title: "Rollout of the new checkout",
        preview: {
          show: "bullets",
          bullets: ["10% on Monday, everyone by Friday", "One switch brings the old one back"],
        },
        full: { preset: "document", file: "rollout.md" },
      },
    },
    questions: [
      {
        ...yesOrNo(
          "Checkout",
          "Does it start on Monday, with a tenth?",
          "One customer in ten sees it.",
          "Everyone keeps the old one.",
        ),
        card: "rollout",
      },
    ],
  };
});

const DAYS = ["Mon 5", "Tue 6", "Wed 7", "Thu 8", "Fri 9"];
const TIMES = ["09:00", "11:30", "14:00", "16:30"];

const datePicker = (says: string) => ({
  title: "Pick a day and a time",
  height: 104,
  html: `<!doctype html>
<html>
  <head>
    <style>
      body { display: grid; gap: 8px; }
      div { display: flex; gap: 6px; }
      button {
        flex: 1; min-width: 0; padding: 8px 2px; white-space: nowrap; font: inherit; cursor: pointer;
        color: var(--foreground); background: var(--card);
        border: 1px solid var(--border); border-radius: 8px;
      }
      button[aria-pressed="true"] {
        color: var(--primary-foreground); background: var(--primary); border-color: var(--primary);
      }
    </style>
  </head>
  <body>
    <div role="group" aria-label="Day">${DAYS.map((day) => `<button type="button" aria-pressed="false">${day}</button>`).join("")}</div>
    <div role="group" aria-label="Time">${TIMES.map((time) => `<button type="button" aria-pressed="false">${time}</button>`).join("")}</div>
    <script>
      const groups = [...document.querySelectorAll("[role=group]")];
      const picked = window.t3State ?? [];
      const show = () => groups.forEach((group, index) => {
        for (const each of group.children) each.setAttribute("aria-pressed", String(each.textContent === picked[index]));
      });
      show();
      document.addEventListener("click", ({ target }) => {
        const group = target.closest("button")?.parentElement;
        if (!group) return;
        picked[groups.indexOf(group)] = target.textContent;
        show();
        const [day, time] = picked;
        window.t3Fill(${JSON.stringify(says)} + [day && day + " January", time && "at " + time].filter(Boolean).join(" ") + ".", picked);
      });
    </script>
  </body>
</html>`,
});

const panelMail = {
  title: "When does the carpenter come?",
  kind: "today",
  body: "Oak & Sons can come on any day that week. The visit takes about an hour, and someone has to open the door.",
  panel: datePicker("Let them come on "),
};

const SPEND_GUIDELINES = `Up to **$25** for a test run is fine when a smaller run came first.

- A new subscription always comes to me, whatever it costs.
- Ask once for the whole job, not once for each part.
- Say what I get for it, and what happens without it.
`;

const delayedMail = {
  title: "Renew the shop's domain?",
  kind: "today",
  body: "It runs out on 30 January. Renewing takes a minute, for one year or for three.",
  questions: [
    yesOrNo(
      "Domain",
      "Is it renewed for three years?",
      "The price stays the same until then.",
      "One year, and I ask again.",
    ),
  ],
};

const answeredMail = {
  title: "Which day is the stocktaking?",
  kind: "today",
  body: "The shop has to be closed for it, and the last one took five hours.",
  questions: [
    {
      id: "Day",
      header: "Day",
      question: "Which day suits you?",
      options: [
        { label: "Sunday", description: "Closed anyway, and it costs the weekend." },
        { label: "Monday", description: "The quietest day of the week." },
      ],
    },
  ],
};

const withdrawnMail = {
  title: "Order more gift boxes?",
  kind: "today",
  body: "There are 40 left, and December took 25 a week.",
  questions: [
    yesOrNo("Boxes", "Do I order 200 more?", "They are here in a week.", "The 40 have to do."),
  ],
};

const signedOnlyMail = {
  title: "Print the price tags again?",
  kind: "today",
  body: "Eleven tags still show the old price. A new sheet is ready on the tablet.",
  questions: [
    yesOrNo("Tags", "Do I print the sheet?", "All eleven are on it.", "The old ones stay for now."),
  ],
};

const arrives = (
  desk: Machine,
  from: Machine,
  threadTitle: string,
  mail: Parameters<typeof sendFromThread>[1],
) => sendFromThread(from, mail, threadTitle).pipe(Effect.tap(() => inQueue(desk, mail.title)));

const sendWithSummary = Effect.fn("mailboxGate.sendWithSummary")(function* ({
  desk,
  laptop,
}: Pair) {
  yield* desk.summarizes(longMail.title, longMailInShort);
  yield* sendFromThread(laptop, longMail, "Watch the receipts import");
  const { id } = yield* inQueue(desk, longMailInShort.title, Duration.seconds(90));
  const { written, originalTitle } = yield* read(desk, id);
  yield* check(
    "a long mail has a summary, and its original",
    written?.message === longMailInShort.message && originalTitle === longMail.title,
    { written, originalTitle },
  );
});

const showPanelInThread = Effect.fn("mailboxGate.showPanelInThread")(function* (desk: Machine) {
  const threadId = yield* desk.startThread("Book the window cleaner", [
    {
      tool: "t3_composer_panel",
      arguments: { panel: datePicker("Book the window cleaner for ") },
    },
  ]);
  yield* until(
    "a thread on desk ends its turn with a panel",
    Effect.scoped(
      Effect.flatMap(desk.client, (rpc) =>
        rpc["orchestration.getThreadProjection"]({
          threadId: ThreadId.make(threadId),
          fields: ["runs"],
        }),
      ),
    ).pipe(
      Effect.map(({ thread, runs }) =>
        thread.composerPanel != null && runs.every(({ status }) => status === "completed")
          ? true
          : null,
      ),
    ),
    Duration.seconds(60),
  );
});

const putOffToTomorrow = Effect.fn("mailboxGate.putOffToTomorrow")(function* ({
  desk,
  laptop,
}: Pair) {
  const { sent } = yield* arrives(desk, laptop, "Look after the website", delayedMail);
  const backAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { days: 1 }));
  yield* Effect.scoped(
    Effect.flatMap(desk.client, (rpc) =>
      rpc["mailbox.delay"]({ mailIds: [sent.mailId], until: backAt }),
    ),
  );
});

const answerWhileAgentWorks = Effect.fn("mailboxGate.answerWhileAgentWorks")(function* ({
  desk,
  laptop,
}: Pair) {
  const path = yield* Path.Path;
  yield* laptop.startThread("Plan the stocktaking", [
    { tool: "t3_mail_send", arguments: answeredMail },
    { waitFor: path.join(laptop.home, "never") },
  ]);
  const { id } = yield* inQueue(desk, answeredMail.title);
  yield* reply(desk, id, {
    text: "Tell the two students, they wanted to help.",
    answers: { Day: { picked: ["Monday"] } },
  });
  yield* untilUndoIsOver(desk, id);
});

const withdraw = Effect.fn("mailboxGate.withdraw")(function* ({ desk, laptop }: Pair) {
  const { threadId, sent } = yield* arrives(
    desk,
    laptop,
    "Keep the packing table stocked",
    withdrawnMail,
  );
  yield* callFrom(
    laptop,
    threadId,
    "t3_mail",
    {
      action: "withdraw",
      mailId: sent.mailId,
      reason: "I found two more cartons in the cellar, so there are enough until spring.",
    },
    SentMail,
  );
  yield* until(
    "the mail is withdrawn",
    read(desk, sent.mailId).pipe(
      Effect.map(({ closing }) => (closing?.outcome === "withdrawn" ? true : null)),
    ),
  );
});

const answerWaitsForSignedOnly = Effect.fn("mailboxGate.answerWaitsForSignedOnly")(function* ({
  desk,
  tablet,
}: Machines) {
  const { sent } = yield* arrives(desk, tablet, "Check the price tags", signedOnlyMail);
  yield* tablet.stop;
  yield* tablet.changeSettingsFile({ signedMessagesOnly: true });
  yield* tablet.start;
  yield* reply(desk, sent.mailId, {
    text: "Use the thick paper.",
    answers: { Tags: { picked: ["Yes"] } },
  });
  yield* until(
    `the answer waits for "Signed only"`,
    read(desk, sent.mailId).pipe(
      Effect.map(({ messages }) => {
        const said = messages.at(-1);
        return said?.by === "user" &&
          said.delivery.reached === "not_yet" &&
          said.delivery.waits?.reason === "signed_only"
          ? true
          : null;
      }),
    ),
    Duration.seconds(90),
  );
});

const toScreener = Effect.fn("mailboxGate.toScreener")(function* (
  desk: Machine,
  from: Machine,
  threadTitle: string,
  mail: Parameters<typeof sendFromThread>[1],
) {
  const { sent } = yield* sendFromThread(from, mail, threadTitle);
  yield* until(
    "a side chat of the policy thread reads it",
    desk.prompts.pipe(
      Effect.map(
        (all) => all.find(({ prompt }) => prompt.includes(`Title: "${mail.title}"`)) ?? null,
      ),
    ),
    Duration.seconds(60),
  );
  return {
    decides: (verdict: Record<string, unknown>) =>
      callFrom(desk, `mail-screener:${sent.mailId}`, "t3_mail_screen", verdict, Screened),
  };
});

const bundleOfThree = Effect.fn("mailboxGate.bundleOfThree")(function* (
  { desk, laptop }: Pair,
  open: ReadonlyArray<MailId>,
) {
  const title = "The thank-you card for regulars";
  const { decides } = yield* toScreener(desk, laptop, "Thank our regulars", {
    title,
    body: "Sixty cards are written and stamped. They can go into the box today.",
    kind: "decision",
    actions: [{ id: "post", label: "Post them", says: "Post all sixty today." }],
  });
  yield* decides({
    action: "bundle",
    with: open,
    title: "Three small things for the shop",
    message: "Each takes a second, and none can wait for Monday.",
  });
  yield* inQueue(desk, title);
});

const smallAsks = [
  {
    title: "Coffee beans",
    body: "The last bag is open. The usual roaster delivers tomorrow.",
    kind: "today",
    questions: [plainYesOrNo("Beans", "Order the usual coffee beans?")],
  },
  {
    title: "The window for January",
    body: "The Christmas books go back on the shelf tonight, so the window is free.",
    kind: "today",
    questions: [
      {
        id: "Window",
        header: "Window",
        question: "What goes into it?",
        options: [
          { label: "Cookbooks", description: "Eight new ones came in this week." },
          { label: "Travel", description: "It sold best last January." },
          { label: "Local authors", description: "Two of them would read here." },
        ],
      },
    ],
  },
] as const;

const screenedMails = Effect.fn("mailboxGate.screenedMails")(function* (pair: Pair) {
  const { desk, laptop } = pair;
  const asks = [
    yield* arrives(desk, desk, "Keep the kitchen stocked", smallAsks[0]),
    yield* arrives(desk, laptop, "Dress the shop window", smallAsks[1]),
  ];
  const policy = yield* desk.startThread("User policy", []);
  yield* desk.updateSettings({ mailbox: { screenerThreadId: ThreadId.make(policy) } });

  yield* bundleOfThree(
    pair,
    asks.map(({ sent }) => sent.mailId),
  );

  const letIn = "Send the January newsletter?";
  const newsletter = yield* toScreener(desk, laptop, "Write the newsletter", {
    title: letIn,
    body: "It goes to 820 readers. The text is the one you read on Friday, with the new opening hours.",
    kind: "decision",
    questions: [
      yesOrNo(
        "Newsletter",
        "Does it go out today?",
        "All 820 have it by noon.",
        "It waits for your word.",
      ),
    ],
  });
  yield* newsletter.decides({
    action: "admit",
    question: {
      header: "Newsletters",
      question: "May a newsletter you have read go out without a mail?",
      options: [
        { label: "Always", description: "I only ask when the text changed after you read it." },
        { label: "Never", description: "Every newsletter still comes to you." },
      ],
    },
  });
  yield* inQueue(desk, letIn);

  const userWords = "Anything that customers see is tested on the old till first.";
  const rules = yield* desk.startThread("How we test", []);
  const messageId = yield* saysInThread(desk, rules, `${userWords} Then it goes to the new one.`);
  const returned = "Which till gets the new receipt first?";
  const receipt = yield* toScreener(desk, desk, "Redesign the receipt", {
    title: returned,
    body: "The new receipt prints on both tills. One of them has to go first.",
    kind: "decision",
    questions: [
      {
        id: "Till",
        header: "Till",
        question: "Which one goes first?",
        options: [{ label: "The old till" }, { label: "The new till" }],
      },
    ],
  });
  yield* receipt.decides({
    action: "return",
    userWords,
    saidIn: { threadId: rules, messageId },
    note: "Customers see the receipt, so the old till goes first.",
  });
  yield* until(
    "the thread that sent it goes on by the user's words",
    desk.prompts.pipe(
      Effect.map((all) =>
        all.some(({ prompt }) => prompt.includes(userWords) && prompt.includes(returned))
          ? true
          : null,
      ),
    ),
  );
});

const showGuidelines = Effect.fn("mailboxGate.showGuidelines")(function* (desk: Machine) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const guidelines = path.join(desk.home, "spending.md");
  yield* fs.writeFileString(guidelines, SPEND_GUIDELINES);
  yield* desk.updateSettings({ mailbox: { spendGuidelinesPath: guidelines } });
});

export const sendRichMails = Effect.fn("mailboxGate.sendRichMails")(function* (machines: Machines) {
  const { desk, laptop } = machines;
  const pictures = yield* drawPictures(laptop);
  yield* showGuidelines(desk);
  yield* Effect.all(
    [
      answerWaitsForSignedOnly(machines),
      Effect.all(
        [
          withdraw(machines),
          answerWhileAgentWorks(machines),
          putOffToTomorrow(machines),
          showPanelInThread(desk),
          arrives(desk, laptop, "Get the shelves repaired", panelMail),
          Effect.flatMap(cardsMail(laptop, pictures), (mail) =>
            arrives(desk, laptop, "Build the new checkout", mail),
          ),
          Effect.flatMap(documentsMail(laptop), (mail) =>
            arrives(desk, laptop, "Plan the move", mail),
          ),
          sendWithSummary(machines),
        ],
        { discard: true },
      ),
    ],
    { concurrency: 2, discard: true },
  );
  yield* screenedMails(machines);
  yield* Console.log("  ok  summary, documents, cards, panel, delayed, answered, withdrawn");
  yield* Console.log(`  ok  an answer waits for "Signed only" on ${machines.tablet.name}`);
  yield* Console.log("  ok  three asks in one row, the policy agent's question, a returned mail");
});
