import * as Layer from "effect/Layer";

import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as StillCopies from "../htmlRender/StillCopies.ts";
import * as MailArrivals from "./MailArrivals.ts";
import * as Mailbox from "./Mailbox.ts";
import * as MailCarriers from "./MailCarriers.ts";
import * as MailCourier from "./MailCourier.ts";
import * as MailFiles from "./MailFiles.ts";
import * as MailFromTurn from "./MailFromTurn.ts";
import * as MailOutbox from "./MailOutbox.ts";
import * as MailPush from "./MailPush.ts";
import * as MailReplyClassifier from "./MailReplyClassifier.ts";
import * as MailScreener from "./MailScreener.ts";
import * as MailScreening from "./MailScreening.ts";
import * as MailStore from "./MailStore.ts";
import * as MailThumbnails from "./MailThumbnails.ts";
import * as MailToPolicyAgent from "./MailToPolicyAgent.ts";
import * as MailToThread from "./MailToThread.ts";
import * as MailWriter from "./MailWriter.ts";
import * as OutboxFiles from "./OutboxFiles.ts";
import * as OutboxStore from "./OutboxStore.ts";
import * as ReplyAttachments from "./ReplyAttachments.ts";
import * as UserWords from "./UserWords.ts";

export const layerWithoutHtmlRender = Layer.mergeAll(
  MailCourier.layer,
  MailToPolicyAgent.layer,
  MailToThread.layer.pipe(Layer.provide(ReplyAttachments.layer)),
  MailFromTurn.layer,
  MailOutbox.layer,
  MailScreening.layer,
).pipe(
  Layer.provideMerge(Layer.mergeAll(MailCarriers.layer, OutboxFiles.layer)),
  Layer.provideMerge(Layer.mergeAll(Mailbox.layer, MailArrivals.layer, UserWords.layer)),
  Layer.provideMerge(Layer.mergeAll(MailStore.layer, MailFiles.layer, OutboxStore.layer)),
  Layer.provideMerge(
    Layer.mergeAll(MailWriter.layer, MailScreener.layer, MailPush.layer, MailThumbnails.layer),
  ),
);

export const layer = layerWithoutHtmlRender.pipe(
  Layer.provide(Layer.mergeAll(HtmlRender.layer, StillCopies.layer, MailReplyClassifier.layer)),
);
