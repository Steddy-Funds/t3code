import {
  type MailCards,
  type MailId,
  type MailKind,
  MailWritten,
  type ModelSelection,
  type OpenMailQuestion,
  ProviderInstanceId,
  TextGenerationError,
} from "@t3tools/contracts";
import type {
  MailCardPreviewInput,
  MailMessageGenerationResult,
  MailQuestionSummaryInput,
} from "@t3tools/provider-core/server/textGeneration";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { scrubSecrets } from "../feedback/scrubFeedback.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";

export interface MailToWrite {
  readonly id: MailId;
  readonly kind: MailKind;
  readonly title: string;
  readonly body: string;
  readonly questions: ReadonlyArray<OpenMailQuestion>;
  readonly cards?: MailCards | undefined;
}

export class MailWriter extends Context.Service<
  MailWriter,
  { readonly write: (mail: MailToWrite) => Effect.Effect<MailWritten | null> }
>()("t3/mailbox/MailWriter") {}

const NEON_WRITERS: ReadonlyArray<ModelSelection> = [
  { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-4-neon" },
  { instanceId: ProviderInstanceId.make("cursor"), model: "gemini-4-neon" },
];

const MAX_PREVIEW_BULLETS = 5;

const decodeMailWritten = Schema.decodeUnknownEffect(MailWritten);

const normalizeBullet = (raw: string): string =>
  raw
    .trim()
    .replace(/^(?:[-*•]\s+)/u, "")
    .trim();

const extractBulletPreviews = (cards: MailCards | undefined): ReadonlyArray<MailCardPreviewInput> =>
  Object.entries(cards ?? {}).flatMap(([cardId, card]) =>
    card.preview.show === "bullets"
      ? [
          {
            cardId,
            title: scrubSecrets(card.title),
            ...(card.preview.note !== undefined ? { note: scrubSecrets(card.preview.note) } : {}),
            ...(card.preview.badge !== undefined
              ? { badge: scrubSecrets(card.preview.badge) }
              : {}),
            bullets: card.preview.bullets.map((bullet) => scrubSecrets(bullet)),
          },
        ]
      : [],
  );

const prepareMailInput = (mail: MailToWrite) => {
  const questions: ReadonlyArray<MailQuestionSummaryInput> = mail.questions.map((question) => ({
    header: scrubSecrets(question.header),
    question: scrubSecrets(question.question),
  }));
  const cardPreviews = extractBulletPreviews(mail.cards);
  return {
    title: scrubSecrets(mail.title),
    body: scrubSecrets(mail.body),
    questions,
    cardPreviews,
  };
};

const toMailWritten = (
  generated: MailMessageGenerationResult,
  fallbackSelection: ModelSelection,
  allowedCardIds: ReadonlySet<string>,
): Effect.Effect<MailWritten, TextGenerationError> => {
  const title = generated.title.trim();
  const message = generated.message.trim();
  if (title.length === 0 || message.length === 0) {
    return Effect.fail(
      new TextGenerationError({
        operation: "generateMailMessage",
        detail: "Mail writer returned empty title or summary.",
        answered: true,
      }),
    );
  }
  const usedSelection = generated.modelSelection ?? fallbackSelection;
  const filteredPreviews =
    allowedCardIds.size > 0 && generated.previews !== undefined
      ? Object.fromEntries(
          Object.entries(generated.previews).flatMap(([cardId, bullets]) => {
            if (!allowedCardIds.has(cardId)) return [];
            const cleaned = bullets
              .map(normalizeBullet)
              .filter((bullet) => bullet.length > 0)
              .slice(0, MAX_PREVIEW_BULLETS);
            return cleaned.length > 0 ? [[cardId, cleaned] as const] : [];
          }),
        )
      : undefined;
  const previews =
    filteredPreviews !== undefined && Object.keys(filteredPreviews).length > 0
      ? filteredPreviews
      : undefined;
  return decodeMailWritten({
    title,
    message,
    ...(previews !== undefined ? { previews } : {}),
    writtenBy: `${usedSelection.instanceId}/${usedSelection.model}`,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: "generateMailMessage",
          detail: "Mail writer output did not match MailWritten.",
          answered: true,
          cause,
        }),
    ),
  );
};

const make = Effect.gen(function* () {
  const textGeneration = yield* TextGeneration.TextGeneration;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const writerDir = path.join(serverConfig.providerStatusCacheDir, "mail-writer");

  const resolveCwd = fileSystem.makeDirectory(writerDir, { recursive: true }).pipe(
    Effect.as(writerDir),
    Effect.orElseSucceed(() => serverConfig.stateDir),
  );

  const write = Effect.fn("MailWriter.write")(
    function* (mail: MailToWrite): Effect.fn.Return<MailWritten | null> {
      const prepared = prepareMailInput(mail);
      const allowedCardIds = new Set(prepared.cardPreviews.map((card) => card.cardId));
      const cwd = yield* resolveCwd;

      const tryWrite = (
        modelSelection: ModelSelection,
        options: {
          readonly fallback: boolean;
          readonly excludedModelSelections?: ReadonlyArray<
            Pick<ModelSelection, "instanceId" | "model">
          >;
        },
      ) =>
        textGeneration
          .generateMailMessage({
            cwd,
            kind: mail.kind,
            title: prepared.title,
            body: prepared.body,
            questions: prepared.questions,
            ...(prepared.cardPreviews.length > 0 ? { cardPreviews: prepared.cardPreviews } : {}),
            modelSelection,
            fallback: options.fallback,
            ...(options.excludedModelSelections
              ? { excludedModelSelections: options.excludedModelSelections }
              : {}),
          })
          .pipe(
            Effect.flatMap((generated) => toMailWritten(generated, modelSelection, allowedCardIds)),
            Effect.asSome,
            Effect.catch((error) =>
              Effect.logInfo("A mail writer could not run", {
                mailId: mail.id,
                instanceId: modelSelection.instanceId,
                model: modelSelection.model,
                detail: error.detail.slice(0, 200),
              }).pipe(Effect.as(Option.none<MailWritten>())),
            ),
            Effect.catchDefect((defect) =>
              Effect.logInfo("A mail writer failed unexpectedly", {
                mailId: mail.id,
                instanceId: modelSelection.instanceId,
                model: modelSelection.model,
                errorType: defect instanceof Error ? defect.name : typeof defect,
              }).pipe(Effect.as(Option.none<MailWritten>())),
            ),
          );

      const tried: Array<Pick<ModelSelection, "instanceId" | "model">> = [];
      for (const selection of NEON_WRITERS) {
        const written = yield* tryWrite(selection, { fallback: false });
        if (Option.isSome(written)) return written.value;
        tried.push({ instanceId: selection.instanceId, model: selection.model });
      }

      const settings = yield* serverSettings.getSettings.pipe(Effect.option);
      if (Option.isNone(settings)) return null;

      const fallbackWritten = yield* tryWrite(settings.value.textGenerationModelSelection, {
        fallback: true,
        excludedModelSelections: tried,
      });
      return Option.getOrNull(fallbackWritten);
    },
    (effect, mail) =>
      effect.pipe(
        Effect.catchDefect((defect) =>
          Effect.logWarning("MailWriter failed unexpectedly", {
            mailId: mail.id,
            errorType: defect instanceof Error ? defect.name : typeof defect,
          }).pipe(Effect.as(null)),
        ),
      ),
  );

  return MailWriter.of({ write });
});

export const layer = Layer.effect(MailWriter, make);
