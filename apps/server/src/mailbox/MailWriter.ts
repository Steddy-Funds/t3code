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
import type { MailMessageGenerationResult } from "@t3tools/provider-core/server/textGeneration";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  type MailLinkGuardState,
  prepareMailInput,
  restoreProtectedLinks,
  validateMailWrittenOutput,
} from "./mailWriterGuards.ts";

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

// All three attempts (25 + 25 + 35 = 85 s) fit inside Mailbox's 90 s writer budget.
const NEON_ATTEMPT_TIMEOUT = Duration.seconds(25);
const FALLBACK_ATTEMPT_TIMEOUT = Duration.seconds(35);
const MAX_PREVIEW_BULLETS = 5;

const decodeMailWritten = Schema.decodeUnknownEffect(MailWritten);

const normalizeBullet = (raw: string): string =>
  raw
    .trim()
    .replace(/^(?:[-*•]\s+)/u, "")
    .trim();

const toMailWritten = (
  generated: MailMessageGenerationResult,
  fallbackSelection: ModelSelection,
  allowedCardIds: ReadonlySet<string>,
  guard: MailLinkGuardState,
): Effect.Effect<MailWritten, TextGenerationError> => {
  const rawTitle = generated.title.trim();
  const rawMessage = generated.message.trim();
  if (rawTitle.length === 0 || rawMessage.length === 0) {
    return Effect.fail(
      new TextGenerationError({
        operation: "generateMailMessage",
        detail: "Mail writer returned empty title or summary.",
        answered: true,
      }),
    );
  }
  const usedSelection = generated.modelSelection ?? fallbackSelection;
  const rawFilteredPreviews =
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
  const rawPreviews =
    rawFilteredPreviews !== undefined && Object.keys(rawFilteredPreviews).length > 0
      ? rawFilteredPreviews
      : undefined;

  const title = restoreProtectedLinks(rawTitle, guard.placeholderToTarget);
  const message = restoreProtectedLinks(rawMessage, guard.placeholderToTarget);
  const previews =
    rawPreviews !== undefined
      ? Object.fromEntries(
          Object.entries(rawPreviews).map(([cardId, bullets]) => [
            cardId,
            bullets.map((bullet) => restoreProtectedLinks(bullet, guard.placeholderToTarget)),
          ]),
        )
      : undefined;

  const problem = validateMailWrittenOutput({
    rawTitle,
    rawMessage,
    rawPreviews,
    restoredTitle: title,
    restoredMessage: message,
    restoredPreviews: previews,
    guard,
  });
  if (problem !== null) {
    return Effect.fail(
      new TextGenerationError({
        operation: "generateMailMessage",
        detail: problem,
        answered: true,
      }),
    );
  }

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
      const cwd = yield* resolveCwd;

      const tryWrite = (
        modelSelection: ModelSelection,
        options: {
          readonly fallback: boolean;
          readonly timeout: Duration.Duration;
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
            Effect.timeoutOrElse({
              duration: options.timeout,
              orElse: () =>
                Effect.fail(
                  new TextGenerationError({
                    operation: "generateMailMessage",
                    detail: `Mail writer attempt timed out after ${Duration.toSeconds(options.timeout)}s.`,
                  }),
                ),
            }),
            Effect.flatMap((generated) =>
              toMailWritten(generated, modelSelection, prepared.allowedCardIds, prepared.guard),
            ),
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
        const written = yield* tryWrite(selection, {
          fallback: false,
          timeout: NEON_ATTEMPT_TIMEOUT,
        });
        if (Option.isSome(written)) return written.value;
        tried.push({ instanceId: selection.instanceId, model: selection.model });
      }

      const settings = yield* serverSettings.getSettings.pipe(Effect.option);
      if (Option.isNone(settings)) return null;

      const fallbackWritten = yield* tryWrite(settings.value.textGenerationModelSelection, {
        fallback: true,
        timeout: FALLBACK_ATTEMPT_TIMEOUT,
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
