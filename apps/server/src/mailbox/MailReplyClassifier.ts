import { type MailReplyKind, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import {
  buildMailReplyKindPrompt,
  type MailReplyKindPromptInput,
  mailReplyVerdict,
} from "@t3tools/provider-core/server/textGenerationPrompts";
import { createModelSelection } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";

const MODEL = "gpt-6-luna";

export type Classify = (
  input: MailReplyKindPromptInput,
) => Effect.Effect<MailReplyKind["is"] | null>;

export const MailReplyClassifier = Context.Reference<Classify>("t3/mailbox/MailReplyClassifier", {
  defaultValue: () => () => Effect.succeed(null),
});

const make = Effect.gen(function* () {
  const generators = yield* TextGenerators.TextGenerators;
  const generation = yield* TextGeneration.TextGeneration;
  const files = yield* FileSystem.FileSystem;

  return Effect.fn("MailReplyClassifier.classify")(
    function* (input: MailReplyKindPromptInput) {
      const { system, user } = buildMailReplyKindPrompt(input);
      const generator = yield* generators.pick("", MODEL);
      if (generator !== undefined) {
        const text = yield* generators
          .stream(generator.id, {
            model: MODEL,
            system,
            user,
            params: { reasoning_effort: "none" },
            maxOutputTokens: 256,
          })
          .pipe(
            Stream.runFold(
              () => "",
              (text, chunk) => (chunk._tag === "text" ? text + chunk.text : text),
            ),
          );
        return mailReplyVerdict(text);
      }
      const cwd = yield* files.makeTempDirectoryScoped({ prefix: "t3-mail-reply-" });
      const result = yield* generation.generateTranscriptionPostProcessing({
        cwd,
        requiredDriver: ProviderDriverKind.make("codex"),
        prompt: `${system}\n\n${user}\n\nPut the label alone in the transcription field.`,
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), MODEL, [
          { id: "reasoningEffort", value: "none" },
        ]),
      });
      return mailReplyVerdict(result.transcription);
    },
    Effect.scoped,
    Effect.orElseSucceed(() => null),
  );
});

export const layer = Layer.effect(MailReplyClassifier, make);
