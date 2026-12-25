import * as Schema from "effect/Schema";

import { PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ChatAttachmentId } from "./chatAttachment.ts";

const panelFields = { title: TrimmedNonEmptyString, height: PositiveInt };

export const ComposerPanelFile = Schema.Struct({ file: TrimmedNonEmptyString });

export const ComposerPanel = Schema.Struct({
  ...panelFields,
  page: Schema.Union([Schema.Struct({ attachmentId: ChatAttachmentId }), ComposerPanelFile]),
});
export type ComposerPanel = typeof ComposerPanel.Type;

export const ComposerPanelInput = Schema.Union([
  Schema.Struct({ ...panelFields, html: Schema.NonEmptyString }),
  Schema.Struct({ ...panelFields, path: TrimmedNonEmptyString }),
]);
export type ComposerPanelInput = typeof ComposerPanelInput.Type;
