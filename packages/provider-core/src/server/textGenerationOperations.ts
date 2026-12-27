import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { type ChatAttachment, type ModelSelection, TextGenerationError } from "@t3tools/contracts";
import { formatGeneratedBranchName, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import { extractJsonObject } from "@t3tools/shared/schemaJson";

import type {
  MailMessageGenerationInput,
  MailMessageGenerationResult,
  ProviderTextGeneration,
} from "./textGeneration.ts";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildMailMessagePrompt,
  buildPrContentPrompt,
  buildReviewGuidePrompt,
  buildThreadRecordPrompt,
  buildThreadTitlePrompt,
  selectMailCardPreviews,
} from "./textGenerationPrompts.ts";
import {
  sanitizeCommitSubject,
  sanitizeMailTitle,
  sanitizePrTitle,
  sanitizeThreadTitle,
} from "./textGenerationUtils.ts";

export const TranscriptionPostProcessingOutput = Schema.Struct({ transcription: Schema.String });

// Only for runners that decode JSON from plain text: with an enforced schema, also asking for
// a JSON object makes some models put a JSON string inside the "transcription" field.
const TRANSCRIPTION_JSON_REPLY_INSTRUCTION =
  'Return only a JSON object with a single "transcription" string containing the cleaned transcript. This response format overrides any output-format instructions above. Do not include Markdown fences or commentary.';

export type Operation = keyof ProviderTextGeneration;

export interface Request<S extends Schema.Top> {
  readonly operation: Operation;
  readonly cwd: string;
  readonly prompt: string;
  readonly outputSchema: S;
  readonly modelSelection: ModelSelection;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** Bounds the model's answer; a runner that times it itself excludes its provider's startup. */
  readonly responseTimeout?: `${number} ${Duration.Unit}` | undefined;
  /** Investigate cwd with read-only tools across turns; fail if the runner cannot guarantee read-only access. */
  readonly investigate?:
    | {
        readonly timeoutMs: number;
        /** cwd holds the content under review; paths the user configured resolve here instead. */
        readonly projectCwd: string;
      }
    | undefined;
  readonly isAvailabilityCheck?: boolean | undefined;
  readonly fallback?: boolean | undefined;
  readonly gatewayKey?: Redacted.Redacted<string> | undefined;
}

const INVESTIGATION_TIMEOUT_MS = 15 * 60_000;

export const investigationUnsupported = (operation: Operation, provider: string) =>
  new TextGenerationError({
    operation,
    detail: `${provider} cannot investigate a checkout read-only. Choose another review guide model, or source control writer model when none is set.`,
  });

export type Runner = <S extends Schema.Top>(
  request: Request<S>,
) => Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]>;

export const withoutInvestigation =
  (provider: string, run: Runner): Runner =>
  (request) =>
    request.investigate
      ? Effect.fail(investigationUnsupported(request.operation, provider))
      : run(request);

export const timeoutResponse =
  (request: Pick<Request<Schema.Top>, "operation" | "responseTimeout">) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | TextGenerationError, R> => {
    const duration = request.responseTimeout;
    return duration === undefined
      ? effect
      : effect.pipe(
          Effect.timeoutOrElse({
            duration,
            orElse: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: request.operation,
                  detail: `Timed out after ${duration}.`,
                }),
              ),
          }),
        );
  };

export const decodeJsonReply = <S extends Schema.Top>(
  request: Pick<Request<S>, "operation" | "outputSchema">,
  provider: string,
  text: string,
) => {
  const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(request.outputSchema));
  return decodeOutput(extractJsonObject(text)).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: request.operation,
          detail: `${provider} returned invalid structured output.`,
          ...(text.trim() !== "" && { answered: true }),
          cause,
        }),
    ),
  );
};

export const generatedThreadTitle = (raw: string) => {
  const title = sanitizeThreadTitle(raw);
  // Some models echo the output schema's key instead of a title.
  return title.toLowerCase() === "title"
    ? Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: 'The model returned the placeholder title "title".',
          answered: true,
        }),
      )
    : Effect.succeed(title);
};

const MAX_MAIL_PREVIEW_BULLETS = 5;

const normalizePreviewBullet = (raw: string): string =>
  raw
    .trim()
    .replace(/^(?:[-*•]\s+)/u, "")
    .trim();

export const normalizeMailMessageResult = (
  generated: {
    readonly title: string;
    readonly message: string;
    readonly previews?: ReadonlyArray<{
      readonly cardId: string;
      readonly bullets: ReadonlyArray<string>;
    }>;
  },
  input: Pick<MailMessageGenerationInput, "cardPreviews" | "modelSelection"> & {
    readonly includedCardIds?: ReadonlySet<string> | undefined;
  },
): Effect.Effect<MailMessageGenerationResult, TextGenerationError> => {
  const title = sanitizeMailTitle(generated.title);
  if (title.length === 0 || title.toLowerCase() === "title") {
    return Effect.fail(
      new TextGenerationError({
        operation: "generateMailMessage",
        detail: "The model returned an empty or placeholder mail title.",
        answered: true,
      }),
    );
  }
  const message = generated.message.trim();
  if (message.length === 0 || message.toLowerCase() === "message") {
    return Effect.fail(
      new TextGenerationError({
        operation: "generateMailMessage",
        detail: "The model returned an empty or placeholder mail summary.",
        answered: true,
      }),
    );
  }
  const allowedCardIds =
    input.includedCardIds ?? selectMailCardPreviews(input.cardPreviews ?? []).includedCardIds;
  const previewsEntries: Array<readonly [string, ReadonlyArray<string>]> = [];
  if (allowedCardIds.size > 0 && generated.previews !== undefined) {
    const seen = new Set<string>();
    for (const entry of generated.previews) {
      if (!allowedCardIds.has(entry.cardId) || seen.has(entry.cardId)) continue;
      const bullets = entry.bullets
        .map(normalizePreviewBullet)
        .filter((bullet) => bullet.length > 0)
        .slice(0, MAX_MAIL_PREVIEW_BULLETS);
      if (bullets.length === 0) continue;
      seen.add(entry.cardId);
      previewsEntries.push([entry.cardId, bullets]);
    }
  }
  return Effect.succeed({
    title,
    message,
    ...(previewsEntries.length > 0 ? { previews: Object.fromEntries(previewsEntries) } : {}),
    modelSelection: input.modelSelection,
  });
};

export function fromRunner(
  name: string,
  runner: Runner,
  options?: {
    readonly timesResponse?: boolean;
    /** The runner makes the model reply in `outputSchema`, so prompts need not ask for JSON. */
    readonly enforcesOutputSchema?: boolean;
    /** The runner's agent has no tools for a review guide: the prompt carries the change. */
    readonly reviewGuideWithoutTools?: boolean;
  },
): ProviderTextGeneration {
  const run: Runner = options?.timesResponse
    ? runner
    : (request) => runner(request).pipe(timeoutResponse(request));

  const generateCommitMessage: ProviderTextGeneration["generateCommitMessage"] = Effect.fn(
    `${name}.generateCommitMessage`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateCommitMessage",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      }),
    });
    return {
      subject: sanitizeCommitSubject(generated.subject),
      body: generated.body.trim(),
      ...("branch" in generated && typeof generated.branch === "string"
        ? { branch: sanitizeFeatureBranchName(generated.branch) }
        : {}),
    };
  });

  const generatePrContent: ProviderTextGeneration["generatePrContent"] = Effect.fn(
    `${name}.generatePrContent`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generatePrContent",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
        threadContext: input.threadContext,
        producedBy: input.producedBy,
      }),
    });
    return { title: sanitizePrTitle(generated.title), body: generated.body.trim() };
  });

  const generateBranchName: ProviderTextGeneration["generateBranchName"] = Effect.fn(
    `${name}.generateBranchName`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateBranchName",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      responseTimeout: input.responseTimeout,
      ...buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
        naming: input.naming,
      }),
    });
    return { branch: formatGeneratedBranchName(generated.branch, input.naming) };
  });

  const generateThreadTitle: ProviderTextGeneration["generateThreadTitle"] = Effect.fn(
    `${name}.generateThreadTitle`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateThreadTitle",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      isAvailabilityCheck: input.isAvailabilityCheck,
      gatewayKey: input.gatewayKey,
      ...buildThreadTitlePrompt({
        message: input.message,
        projectTitle: input.projectTitle,
        previousTitle: input.previousTitle,
        forkSource: input.forkSource,
        linkedContext: input.linkedContext,
        attachments: input.attachments,
        instructions: input.instructions,
      }),
    });
    return {
      title: yield* generatedThreadTitle(generated.title),
      ...(generated.needsRefinement ? { needsRefinement: true } : {}),
    };
  });

  const generateTranscriptionPostProcessing: ProviderTextGeneration["generateTranscriptionPostProcessing"] =
    Effect.fn(`${name}.generateTranscriptionPostProcessing`)(function* (input) {
      return yield* run({
        operation: "generateTranscriptionPostProcessing",
        cwd: input.cwd,
        prompt: options?.enforcesOutputSchema
          ? input.prompt
          : `${input.prompt}\n\n${TRANSCRIPTION_JSON_REPLY_INSTRUCTION}`,
        outputSchema: TranscriptionPostProcessingOutput,
        modelSelection: input.modelSelection,
        fallback: input.requiredDriver === undefined,
      });
    });

  const generateReviewGuide: ProviderTextGeneration["generateReviewGuide"] = Effect.fn(
    `${name}.generateReviewGuide`,
  )(function* (input) {
    const change = options?.reviewGuideWithoutTools ? yield* input.readChange : undefined;
    return yield* run({
      operation: "generateReviewGuide",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      investigate: { timeoutMs: INVESTIGATION_TIMEOUT_MS, projectCwd: input.projectCwd },
      ...buildReviewGuidePrompt({ ...input, change }),
    });
  });

  const generateThreadRecord: ProviderTextGeneration["generateThreadRecord"] = Effect.fn(
    `${name}.generateThreadRecord`,
  )(function* (input) {
    return yield* run({
      operation: "generateThreadRecord",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildThreadRecordPrompt(input),
    });
  });

  const generateMailMessage: ProviderTextGeneration["generateMailMessage"] = Effect.fn(
    `${name}.generateMailMessage`,
  )(function* (input) {
    const { prompt, outputSchema, includedCardIds } = buildMailMessagePrompt({
      kind: input.kind,
      title: input.title,
      body: input.body,
      questions: input.questions,
      cardPreviews: input.cardPreviews,
    });
    const generated = yield* run({
      operation: "generateMailMessage",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      prompt,
      outputSchema,
    });
    return yield* normalizeMailMessageResult(generated, { ...input, includedCardIds });
  });

  return {
    generateThreadRecord,
    generateMailMessage,
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
    generateReviewGuide,
    generateTranscriptionPostProcessing,
  } satisfies ProviderTextGeneration;
}
