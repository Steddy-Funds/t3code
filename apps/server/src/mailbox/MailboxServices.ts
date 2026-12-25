import * as Layer from "effect/Layer";

import * as MailArrivals from "./MailArrivals.ts";
import * as Mailbox from "./Mailbox.ts";
import * as MailCourier from "./MailCourier.ts";
import * as MailFiles from "./MailFiles.ts";
import * as MailOutbox from "./MailOutbox.ts";
import * as MailPush from "./MailPush.ts";
import * as MailScreener from "./MailScreener.ts";
import * as MailScreening from "./MailScreening.ts";
import * as MailStore from "./MailStore.ts";
import * as MailWriter from "./MailWriter.ts";

export const layer = MailCourier.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(Mailbox.layer, MailArrivals.layer, MailOutbox.layer, MailScreening.layer),
  ),
  Layer.provideMerge(Layer.mergeAll(MailStore.layer, MailFiles.layer)),
  Layer.provideMerge(Layer.mergeAll(MailWriter.layer, MailScreener.layer, MailPush.layer)),
);
