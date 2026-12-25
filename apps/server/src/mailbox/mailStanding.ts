import type { IsoDateTime, MailStatus } from "@t3tools/contracts";

export type MailStanding =
  | MailStatus
  | { readonly state: "not_due"; readonly deliverAt: IsoDateTime };

export const afterAgentMessage = (standing: MailStanding): MailStanding => {
  switch (standing.state) {
    case "not_due":
    case "incoming":
    case "delayed":
    case "open":
      return standing;
    case "held":
      return { state: "open" };
    case "closed":
      return standing.outcome === "answered" || standing.outcome === "done"
        ? { state: "open" }
        : standing;
  }
};
