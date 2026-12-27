import { EnvironmentId, type MailDetail, MailId, MailMessageId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";

import { MailHeading } from "./MailHeading";

it("shows the amount under an open money mail's title when the text leaves it out", () => {
  const sentAt = "2026-12-25T12:00:00.000Z";
  const title = "May I spend this?";
  const agent = "Underwriting · December document review and extraction checks";
  const mail: MailDetail = {
    id: MailId.make("00000000-0000-4000-8000-000000000001"),
    revision: 1,
    kind: "money",
    status: { state: "open" },
    title,
    originalTitle: title,
    amount: "$12.40",
    sentAt,
    opened: true,
    origin: {
      arrivedOver: { via: "this_machine", machine: "desk" },
      claimed: {
        environmentId: EnvironmentId.make("desk"),
        machine: "desk",
        origin: "internal",
        client: agent,
      },
    },
    messages: [
      {
        id: MailMessageId.make("00000000-0000-4000-8000-000000000002"),
        seq: 1,
        at: sentAt,
        by: "agent",
        body: "A paid run over the last 400 documents.",
        files: [],
      },
    ],
    questionCount: 0,
    fileCount: 0,
    questions: [],
    actions: [],
    combined: [],
    predictions: {},
    about: [],
    panel: null,
    written: null,
    closing: null,
    draft: null,
  };
  const markup = renderToStaticMarkup(<MailHeading mail={mail} />);
  const heading = new DOMParser().parseFromString(markup, "text/html").body;
  expect(heading.querySelector('[role="header"]')?.textContent).toBe(title);
  expect(heading.textContent).toMatch(/extraction checks · .+ · \$12\.40$/);
});
