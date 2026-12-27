import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { SnapShotSource } from "./chatAttachment.ts";

import { AssistantCitation } from "./assistantCitations.ts";
import {
  EnvironmentId,
  FireDeliveryId,
  ForwardCompatibleArray,
  ForwardCompatibleOptional,
  GuestMessageId,
  GuestShareId,
  MailId,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { QuickActionTaken } from "./composerAction.ts";
import { GUEST_MESSAGE_MAX_LENGTH, GUEST_NAME_MAX_LENGTH } from "./guestShare.ts";
import { Quote, QuoteRequest, SignedFileRef } from "./signedMessage.ts";
import { MailFileName } from "./mailFile.ts";

/** Image and file records reference `ChatAttachment` ids, never bytes. */

export const COMPOSER_CONTEXT_KINDS = [
  "image",
  "file",
  "terminal",
  "element",
  "preview-annotation",
  "review-comment",
  "mention",
  "skill",
  "thread",
  "environment",
  "response",
  "quote",
  "view",
] as const;
export type KnownComposerContextKind = (typeof COMPOSER_CONTEXT_KINDS)[number];

const CONTEXT_ID_MAX_CHARS = 128;
const CONTEXT_ID_PATTERN = /^[a-z0-9_-]+$/i;
const CONTEXT_KIND_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const KNOWN_KIND_PATTERN = new RegExp(`^(?!(?:${COMPOSER_CONTEXT_KINDS.join("|")})$)`);

export const COMPOSER_CONTEXT_LABEL_MAX_CHARS = 200;
export const COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS = 64_000;
const COMPOSER_CONTEXT_ELEMENT_HTML_MAX_CHARS = 8_000;
export const COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS = 8_000;
export const COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS = 16_000;
export const COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS = 32_000;
export const COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS = 8_000;
export const COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS = 2_048;
export const COMPOSER_CONTEXT_PAGE_TITLE_MAX_CHARS = 2_048;
export const COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS = 2_048;
export const COMPOSER_CONTEXT_TAG_NAME_MAX_CHARS = 255;
export const COMPOSER_CONTEXT_PREVIEW_ELEMENTS_MAX = 50;
export const COMPOSER_CONTEXT_PREVIEW_STYLE_CHANGES_MAX = 200;

export const ComposerContextId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CONTEXT_ID_MAX_CHARS),
  Schema.isPattern(CONTEXT_ID_PATTERN),
).pipe(Schema.brand("ComposerContextId"));
export type ComposerContextId = typeof ComposerContextId.Type;

export const ComposerContextReferenceId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CONTEXT_ID_MAX_CHARS),
  Schema.isPattern(CONTEXT_ID_PATTERN),
).pipe(Schema.brand("ComposerContextReferenceId"));
export type ComposerContextReferenceId = typeof ComposerContextReferenceId.Type;

export const ComposerContextKind = TrimmedNonEmptyString.check(
  Schema.isPattern(CONTEXT_KIND_PATTERN),
);
export type ComposerContextKind = typeof ComposerContextKind.Type;

// Duplicates the private ChatAttachmentId rules to avoid an orchestration.ts import cycle.
const ContextAttachmentId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CONTEXT_ID_MAX_CHARS),
  Schema.isPattern(CONTEXT_ID_PATTERN),
);
const ContextLabel = Schema.String.check(Schema.isMaxLength(COMPOSER_CONTEXT_LABEL_MAX_CHARS));
const BoundedString = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const ShortString = BoundedString(COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS);
const NullableShortString = Schema.NullOr(ShortString);
const PageUrl = BoundedString(COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS);
const PageTitle = Schema.NullOr(BoundedString(COMPOSER_CONTEXT_PAGE_TITLE_MAX_CHARS));

export const PullRequestContextMetadata = Schema.Struct({
  number: PositiveInt,
  title: ShortString,
  url: ShortString,
  headBranch: ShortString,
  baseBranch: ShortString,
  state: Schema.Literals(["open", "closed", "merged"]),
  isDraft: Schema.Boolean,
});
export type PullRequestContextMetadata = typeof PullRequestContextMetadata.Type;

const recordBase = {
  version: Schema.Literal(1),
  contextId: ComposerContextId,
  label: ContextLabel,
} as const;

const attachmentBinding = {
  attachmentId: ContextAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  sizeBytes: NonNegativeInt,
} as const;

export const ImageContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("image"),
  ...attachmentBinding,
  source: Schema.optional(SnapShotSource),
});
export type ImageContextRecord = typeof ImageContextRecord.Type;

export const FileContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("file"),
  ...attachmentBinding,
});
export type FileContextRecord = typeof FileContextRecord.Type;

export const TerminalContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("terminal"),
  terminalId: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  terminalLabel: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  lineStart: NonNegativeInt,
  lineEnd: NonNegativeInt,
  text: BoundedString(COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS),
}).check(Schema.makeFilter((record) => record.lineEnd >= record.lineStart));
export type TerminalContextRecord = typeof TerminalContextRecord.Type;

export const ElementContextSource = Schema.Struct({
  functionName: NullableShortString,
  fileName: NullableShortString,
  lineNumber: Schema.NullOr(NonNegativeInt),
  columnNumber: Schema.NullOr(NonNegativeInt),
});
export type ElementContextSource = typeof ElementContextSource.Type;

export const ElementContextDetails = Schema.Struct({
  pageUrl: PageUrl,
  pageTitle: PageTitle,
  tagName: TrimmedNonEmptyString.check(Schema.isMaxLength(COMPOSER_CONTEXT_TAG_NAME_MAX_CHARS)),
  selector: NullableShortString,
  htmlPreview: BoundedString(COMPOSER_CONTEXT_ELEMENT_HTML_MAX_CHARS),
  componentName: NullableShortString,
  source: Schema.NullOr(ElementContextSource),
  styles: BoundedString(COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS),
});
export type ElementContextDetails = typeof ElementContextDetails.Type;

export const ElementContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("element"),
  ...ElementContextDetails.fields,
});
export type ElementContextRecord = typeof ElementContextRecord.Type;

// `optionalKey` rejects explicit undefined within one record, so only that record is dropped.
export const PreviewAnnotationContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("preview-annotation"),
  annotationId: ShortString,
  pageUrl: PageUrl,
  pageTitle: PageTitle,
  comment: BoundedString(COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS),
  targetSummary: ShortString,
  styleChanges: Schema.Array(ShortString).check(
    Schema.isMaxLength(COMPOSER_CONTEXT_PREVIEW_STYLE_CHANGES_MAX),
  ),
  elements: Schema.optionalKey(
    Schema.Array(ElementContextDetails).check(
      Schema.isMaxLength(COMPOSER_CONTEXT_PREVIEW_ELEMENTS_MAX),
    ),
  ),
  elementIds: Schema.optionalKey(
    Schema.Array(ShortString).check(Schema.isMaxLength(COMPOSER_CONTEXT_PREVIEW_ELEMENTS_MAX)),
  ),
  regionCount: Schema.optionalKey(NonNegativeInt),
  strokeCount: Schema.optionalKey(NonNegativeInt),
  styleChangeDetails: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        targetId: ShortString,
        selector: NullableShortString,
        property: ShortString,
        previousValue: BoundedString(COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS),
        value: BoundedString(COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS),
      }),
    ).check(Schema.isMaxLength(COMPOSER_CONTEXT_PREVIEW_STYLE_CHANGES_MAX)),
  ),
  screenshotContextId: Schema.optionalKey(ComposerContextId),
});
export type PreviewAnnotationContextRecord = typeof PreviewAnnotationContextRecord.Type;

/** The image a pin sits on, by identity only: no bytes, and no thread id, so a fork keeps it. */
export const CommentedImage = Schema.Union([
  Schema.Struct({ source: Schema.Literal("attachment"), attachmentId: ContextAttachmentId }),
  Schema.Struct({
    source: Schema.Literal("file"),
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(4_096)),
  }),
  Schema.Struct({
    source: Schema.Literal("tool-output"),
    itemId: TurnItemId,
    index: NonNegativeInt,
  }),
  Schema.Struct({
    source: Schema.Literal("url"),
    url: TrimmedNonEmptyString.check(Schema.isMaxLength(4_096)),
  }),
  Schema.Struct({
    source: Schema.Literal("mail-file"),
    mailId: MailId,
    seq: PositiveInt,
    file: MailFileName,
  }),
]);
export type CommentedImage = typeof CommentedImage.Type;

const UnitInterval = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

/**
 * Where a review comment sits on an image instead of on lines. `x` and `y` are fractions of the
 * image from its top left, so they hold at any zoom or size.
 */
export const ImageCommentAnchor = Schema.Struct({
  image: CommentedImage,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  x: UnitInterval,
  y: UnitInterval,
  /** The number drawn on the pin. */
  pin: PositiveInt,
  /** The image record on the same message: the picture with its pins drawn on. */
  markedContextId: Schema.optionalKey(ComposerContextId),
});
export type ImageCommentAnchor = typeof ImageCommentAnchor.Type;

export const ReviewCommentContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("review-comment"),
  sectionId: Schema.NonEmptyString.check(Schema.isMaxLength(4_096)),
  sectionTitle: ShortString,
  filePath: Schema.NonEmptyString.check(Schema.isMaxLength(2_048)),
  startIndex: NonNegativeInt,
  endIndex: NonNegativeInt,
  rangeLabel: ShortString,
  text: BoundedString(COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS),
  diff: BoundedString(COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS),
  fenceLanguage: Schema.optionalKey(BoundedString(64)),
  pullRequest: Schema.optionalKey(PullRequestContextMetadata),
  image: Schema.optionalKey(ImageCommentAnchor),
}).check(Schema.makeFilter((record) => record.endIndex >= record.startIndex));
export type ReviewCommentContextRecord = typeof ReviewCommentContextRecord.Type;

export const MentionContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("mention"),
  path: Schema.NonEmptyString.check(Schema.isMaxLength(2_048)),
});
export type MentionContextRecord = typeof MentionContextRecord.Type;

export const SkillContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("skill"),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
});
export type SkillContextRecord = typeof SkillContextRecord.Type;

export const ThreadContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("thread"),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: ContextLabel,
});
export type ThreadContextRecord = typeof ThreadContextRecord.Type;

/**
 * One of the user's machines (a T3 Code environment), mentioned so the agent
 * links it or works there. Only identity travels: the agent links it by id,
 * and the user's client supplies its addresses.
 */
export const EnvironmentContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("environment"),
  environmentId: EnvironmentId,
});
export type EnvironmentContextRecord = typeof EnvironmentContextRecord.Type;

/**
 * An earlier assistant response the user is replying to. Only its identity and opening travel:
 * the agent rereads the rest by item id, so a reply costs the same however long the response is.
 */
export const ResponseContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("response"),
  /** Where the response is and how it starts, as the reader saw it. */
  citation: AssistantCitation,
  itemId: TurnItemId,
  /** The subagents whose results that response reported on. */
  subagents: Schema.optional(
    Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        title: ContextLabel,
        /** Set when the subagent's thread lives on a linked environment. */
        environmentId: Schema.optional(EnvironmentId),
      }),
    ).check(Schema.isMaxLength(20)),
  ),
});
export type ResponseContextRecord = typeof ResponseContextRecord.Type;

export const ThreadPlace = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
});
export type ThreadPlace = typeof ThreadPlace.Type;

export const QuoteFired = Schema.Struct({
  by: ThreadPlace,
  deliveryId: FireDeliveryId,
  leftOut: ForwardCompatibleOptional(Schema.Array(SignedFileRef)),
  screenshots: ForwardCompatibleOptional(
    Schema.Struct({ passed: NonNegativeInt, of: NonNegativeInt }),
  ),
  note: Schema.optional(Schema.String),
});
export type QuoteFired = typeof QuoteFired.Type;

export const QuoteContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("quote"),
  request: QuoteRequest,
  quote: Schema.optional(Quote),
  fired: ForwardCompatibleOptional(QuoteFired),
  forwardedFire: ForwardCompatibleOptional(Schema.Literal(true)),
});
export type QuoteContextRecord = typeof QuoteContextRecord.Type;

const isJson = Schema.is(Schema.Json);

const JsonPayload = Schema.Unknown.check(
  Schema.makeFilter((payload) => {
    let encoded: string | undefined;
    try {
      encoded = JSON.stringify(payload);
    } catch {
      return false;
    }
    return encoded !== undefined && encoded.length <= 64_000 && isJson(payload);
  }),
);

export const ViewContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("view"),
  payload: JsonPayload,
});
export type ViewContextRecord = typeof ViewContextRecord.Type;

export const FireClientSurface = Schema.Literals(["desktop", "web", "mobile"]);
export type FireClientSurface = typeof FireClientSurface.Type;

const ViewFields = Schema.Struct({
  takenAt: ForwardCompatibleOptional(Schema.String),
  client: ForwardCompatibleOptional(FireClientSurface),
  inFront: ForwardCompatibleOptional(Schema.Boolean),
  page: ForwardCompatibleOptional(Schema.String),
  focus: ForwardCompatibleOptional(
    Schema.NullOr(
      Schema.Literals(["composer", "timeline", "side", "terminal", "sidebar", "other"]),
    ),
  ),
  thread: ForwardCompatibleOptional(
    Schema.NullOr(
      Schema.Struct({
        ...ThreadPlace.fields,
        atEnd: Schema.Boolean,
        messageIds: Schema.Array(MessageId),
        startsWith: Schema.String,
      }),
    ),
  ),
  mail: ForwardCompatibleOptional(
    Schema.NullOr(
      Schema.Struct({
        mailId: MailId,
        title: Schema.String,
        from: ForwardCompatibleOptional(ThreadPlace),
      }),
    ),
  ),
  threadsInView: ForwardCompatibleOptional(
    ForwardCompatibleArray(
      Schema.Struct({
        ...ThreadPlace.fields,
        where: Schema.Literals(["main", "side", "window", "sidebar"]),
      }),
    ),
  ),
  side: ForwardCompatibleOptional(
    Schema.NullOr(
      Schema.Struct({
        focused: Schema.Boolean,
        fullScreen: Schema.Boolean,
        showing: Schema.String,
      }),
    ),
  ),
  terminal: ForwardCompatibleOptional(Schema.NullOr(Schema.Struct({ focused: Schema.Boolean }))),
  lastLink: ForwardCompatibleOptional(
    Schema.NullOr(
      Schema.Struct({
        url: Schema.String,
        at: Schema.String,
        in: ForwardCompatibleOptional(
          Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId }),
        ),
      }),
    ),
  ),
  leftOut: ForwardCompatibleOptional(ForwardCompatibleArray(Schema.String)),
});
export type FireView = typeof ViewFields.Type;

const decodeView = Schema.decodeUnknownOption(ViewFields);
export function readView(payload: unknown): FireView {
  return Option.getOrElse(decodeView(payload), () => ({}));
}

/** Excludes known discriminators so malformed known records fail their own schema. */
export const UnknownContextRecord = Schema.Struct({
  ...recordBase,
  kind: ComposerContextKind.check(Schema.isPattern(KNOWN_KIND_PATTERN)),
  payload: JsonPayload,
});
export type UnknownContextRecord = typeof UnknownContextRecord.Type;

export const KnownComposerContextRecord = Schema.Union([
  ImageContextRecord,
  FileContextRecord,
  TerminalContextRecord,
  ElementContextRecord,
  PreviewAnnotationContextRecord,
  ReviewCommentContextRecord,
  MentionContextRecord,
  SkillContextRecord,
  ThreadContextRecord,
  EnvironmentContextRecord,
  ResponseContextRecord,
  QuoteContextRecord,
  ViewContextRecord,
]);
export type KnownComposerContextRecord = typeof KnownComposerContextRecord.Type;

export const ComposerContextRecord = Schema.Union([
  ...KnownComposerContextRecord.members,
  UnknownContextRecord,
]);
export type ComposerContextRecord = typeof ComposerContextRecord.Type;

export const COMPOSER_CONTEXT_MAX_RECORDS = 200;
const COMPOSER_CONTEXT_MAX_SERIALIZED_CHARS = 16_000_000;

/**
 * Marks a user message as a guest's, sent by the owner. The message `text` keeps the attributed
 * form the agent reads; clients show `text` here with `name` beside it. Only the server sets it.
 */
export const GuestMessageAttribution = Schema.Struct({
  guestMessageId: GuestMessageId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(GUEST_NAME_MAX_LENGTH)),
  text: Schema.String.check(Schema.isMaxLength(GUEST_MESSAGE_MAX_LENGTH)),
  /** The link the guest used. Only that link's guest may load the message's files. */
  shareId: Schema.optional(GuestShareId),
});
export type GuestMessageAttribution = typeof GuestMessageAttribution.Type;

/** Structured context riding on a user message. Undecodable records are dropped, not fatal. */
export const OrchestrationMessageContext = Schema.Struct({
  version: Schema.Literal(1),
  guest: Schema.optional(GuestMessageAttribution),
  quickAction: ForwardCompatibleOptional(QuickActionTaken),
  /**
   * How many characters at the end of the text its sender typed. Absent for all of them, zero once
   * an agent changed the text. Providers let only typed text open the files it names.
   */
  typedLength: Schema.optional(NonNegativeInt),
  editedByAgent: Schema.optional(Schema.Boolean),
  records: Schema.Array(Schema.Unknown)
    .check(
      Schema.isMaxLength(COMPOSER_CONTEXT_MAX_RECORDS),
      Schema.makeFilter((records) => {
        try {
          return JSON.stringify(records).length <= COMPOSER_CONTEXT_MAX_SERIALIZED_CHARS;
        } catch {
          return false;
        }
      }),
    )
    .pipe(Schema.decodeTo(ForwardCompatibleArray(ComposerContextRecord)))
    .check(
      Schema.makeFilter(
        (records) => new Set(records.map((record) => record.contextId)).size === records.length,
      ),
    ),
});
export type OrchestrationMessageContext = typeof OrchestrationMessageContext.Type;

/** For text the sender only approved, such as a message from an MCP app. */
export const UNTYPED_MESSAGE_CONTEXT: OrchestrationMessageContext = {
  version: 1,
  typedLength: 0,
  records: [],
};
