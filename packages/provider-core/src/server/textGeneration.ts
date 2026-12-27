import type {
  BranchNamingOptions,
  ChatAttachment,
  MailKind,
  ModelSelection,
  ProjectId,
  ProviderDriverKind,
  PullRequestReviewGuide,
  TextGenerationError,
  ThreadRecordChanges,
} from "@t3tools/contracts";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";

import type { TextGenerationPolicy } from "./textGenerationPolicy.ts";
import type { ChangeProducer, ThreadTitleForkSource } from "./textGenerationPrompts.ts";

export interface CommitMessageGenerationInput {
  cwd: string;
  branch: string | null;
  stagedSummary: string;
  stagedPatch: string;
  includeBranch?: boolean;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface CommitMessageGenerationResult {
  subject: string;
  body: string;
  branch?: string | undefined;
}

export interface PrContentGenerationInput {
  cwd: string;
  baseBranch: string;
  headBranch: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
  changeRequestTemplate?: string | undefined;
  threadContext?: string | undefined;
  producedBy?: ReadonlyArray<ChangeProducer> | undefined;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface PrContentGenerationResult {
  title: string;
  body: string;
}

export interface BranchNameGenerationInput {
  naming?: BranchNamingOptions | undefined;
  cwd: string;
  message: string;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
  /** How long to wait for the model's answer once the provider is ready, not for it to start. */
  responseTimeout?: `${number} ${Duration.Unit}` | undefined;
}

export interface BranchNameGenerationResult {
  branch: string;
}

export interface ThreadTitleGenerationInput {
  linkedContext?: string | undefined;
  cwd: string;
  message: string;
  projectTitle?: string | undefined;
  previousTitle?: string | undefined;
  forkSource?: ThreadTitleForkSource | undefined;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  instructions?: string | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
  isAvailabilityCheck?: boolean | undefined;
  gatewayKey?: Redacted.Redacted<string> | undefined;
}

export interface ThreadTitleGenerationResult {
  title: string;
  needsRefinement?: boolean | undefined;
}

export interface ReviewGuideStackLayer {
  readonly number: number;
  readonly title: string | null;
  readonly headSha: string | null;
  readonly state: "open" | "closed" | "merged";
}

export interface ReviewGuideGenerationInput {
  /** A scratch checkout of the pull request's head. */
  cwd: string;
  /** The project folder the checkout was made from; the user's own relative paths resolve here. */
  projectCwd: string;
  number: number;
  title: string;
  description: string;
  baseBranch: string;
  baseCommit: string;
  settledReview: string;
  /** The change as text, for a provider whose agent gets no tools to read the checkout with. */
  readChange: Effect.Effect<string, TextGenerationError>;
  instructions?: string | undefined;
  stack?: ReadonlyArray<ReviewGuideStackLayer> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export type ReviewGuideGenerationResult = Omit<
  PullRequestReviewGuide,
  "headSha" | "generatedAt" | "modelSelection"
>;

export interface TranscriptionPostProcessingInput {
  cwd: string;
  prompt: string;
  modelSelection: ModelSelection;
  requiredDriver?: ProviderDriverKind | undefined;
}

export interface TranscriptionPostProcessingResult {
  transcription: string;
}

export interface ThreadRecordGenerationInput {
  cwd: string;
  threadTitle: string;
  /** The record so far, as Markdown. */
  record: string;
  /** What happened since, oldest first, each message under its own `[m1]` label. */
  messages: string;
  modelSelection: ModelSelection;
}

export interface MailCardPreviewInput {
  readonly cardId: string;
  readonly title: string;
  readonly note?: string | undefined;
  readonly badge?: string | undefined;
  readonly bullets: ReadonlyArray<string>;
}

export interface MailQuestionSummaryInput {
  readonly header: string;
  readonly question: string;
}

export interface MailMessageGenerationInput {
  readonly cwd: string;
  readonly kind: MailKind;
  readonly title: string;
  readonly body: string;
  readonly questions: ReadonlyArray<MailQuestionSummaryInput>;
  readonly cardPreviews?: ReadonlyArray<MailCardPreviewInput> | undefined;
  readonly modelSelection: ModelSelection;
  readonly fallback?: boolean | undefined;
  readonly excludedModelSelections?:
    | ReadonlyArray<Pick<ModelSelection, "instanceId" | "model">>
    | undefined;
}

export interface MailMessageGenerationResult {
  readonly title: string;
  readonly message: string;
  readonly previews?: Readonly<Record<string, ReadonlyArray<string>>> | undefined;
  readonly modelSelection?: ModelSelection | undefined;
}

export interface ProviderTextGeneration {
  readonly generateThreadRecord: (
    input: ThreadRecordGenerationInput,
  ) => Effect.Effect<ThreadRecordChanges, TextGenerationError>;

  readonly generateMailMessage: (
    input: MailMessageGenerationInput,
  ) => Effect.Effect<MailMessageGenerationResult, TextGenerationError>;

  readonly generateTranscriptionPostProcessing: (
    input: TranscriptionPostProcessingInput,
  ) => Effect.Effect<TranscriptionPostProcessingResult, TextGenerationError>;

  readonly generateCommitMessage: (
    input: CommitMessageGenerationInput,
  ) => Effect.Effect<CommitMessageGenerationResult, TextGenerationError>;

  readonly generatePrContent: (
    input: PrContentGenerationInput,
  ) => Effect.Effect<PrContentGenerationResult, TextGenerationError>;

  readonly generateBranchName: (
    input: BranchNameGenerationInput,
  ) => Effect.Effect<BranchNameGenerationResult, TextGenerationError>;

  readonly generateThreadTitle: (
    input: ThreadTitleGenerationInput,
  ) => Effect.Effect<ThreadTitleGenerationResult, TextGenerationError>;

  readonly generateReviewGuide: (
    input: ReviewGuideGenerationInput,
  ) => Effect.Effect<ReviewGuideGenerationResult, TextGenerationError>;
}
