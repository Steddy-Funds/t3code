import {
  ChatAttachment,
  type EnvironmentId,
  getProviderAttachmentLimitError,
  isProviderSendTurnSupportedImageMimeType,
  type MailFile,
  type MailId,
  type MailKey,
  type MailUserMessage,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import {
  attachmentFileExtension,
  createDeterministicAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import type { MailCarrierError, MailFileToFetch } from "./mailCarrier.ts";
import * as MailCarriers from "./MailCarriers.ts";
import { hashOfFile, MailFileSpoiltError } from "./MailFiles.ts";

const decodeAttachment = Schema.decodeUnknownOption(ChatAttachment);

export class ReplyAttachments extends Context.Service<
  ReplyAttachments,
  {
    readonly fetch: (input: {
      readonly mailbox: EnvironmentId;
      readonly key: MailKey;
      readonly mailId: MailId;
      readonly threadId: ThreadId;
      readonly message: MailUserMessage;
    }) => Effect.Effect<
      {
        readonly attached: ReadonlyMap<string, ChatAttachment>;
        readonly verifiedAttachments: ReadonlyArray<ChatAttachment>;
      },
      MailCarrierError | MailFileSpoiltError | PlatformError.PlatformError
    >;
  }
>()("t3/mailbox/ReplyAttachments") {}

const attachmentOf = (threadId: ThreadId, { id }: MailUserMessage, file: MailFile) => {
  const type =
    isProviderSendTurnSupportedImageMimeType(file.mimeType) &&
    file.bytes <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
      ? "image"
      : "file";
  return Option.flatMap(
    Option.fromNullishOr(
      createDeterministicAttachmentId(
        threadId,
        `mail-reply:${id}:${file.name}`,
        type === "file" ? attachmentFileExtension(file.name) : undefined,
      ),
    ),
    (attachmentId) =>
      decodeAttachment({
        type,
        id: attachmentId,
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.bytes,
      }),
  );
};

const make = Effect.gen(function* () {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const carriers = yield* MailCarriers.MailCarriers;
  const documents = yield* DocumentText.DocumentText;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const download = Effect.fn("ReplyAttachments.download")(function* (
    mailbox: EnvironmentId,
    target: string,
    file: Omit<MailFileToFetch, "path">,
  ) {
    const part = `${target}.part`;
    yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
    yield* carriers.to(mailbox).fetchFile({ ...file, path: part });
    const { sha256 } = yield* hashOfFile(part).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );
    if (sha256 !== file.sha256) {
      yield* fileSystem.remove(part, { force: true });
      return yield* new MailFileSpoiltError({ sha256: file.sha256 });
    }
    yield* fileSystem.rename(part, target);
  });

  const bring = Effect.fn("ReplyAttachments.bring")(function* (
    ...[mailbox, target, file]: Parameters<typeof download>
  ) {
    if (!(yield* fileSystem.exists(target))) yield* download(mailbox, target, file);
  });

  return ReplyAttachments.of({
    fetch: Effect.fn("ReplyAttachments.fetch")(function* ({
      mailbox,
      key,
      mailId,
      threadId,
      message,
    }) {
      const attached = new Map<string, ChatAttachment>();
      const verifiedAttachments: ChatAttachment[] = [];
      for (const file of message.reply.files) {
        const attachment = Option.getOrNull(attachmentOf(threadId, message, file));
        const target =
          attachment === null ? null : resolveAttachmentPath({ attachmentsDir, attachment });
        if (attachment === null || target === null) continue;
        const { sha256, bytes } = file;
        const isHere = yield* bring(mailbox, target, { mailId, key, sha256, bytes }).pipe(
          Effect.as(true),
          Effect.catchTags({
            MailRefusedError: (error) =>
              error.refused === "file_not_found" || error.refused === "mail_not_found"
                ? Effect.succeed(false)
                : Effect.fail(error),
          }),
        );
        if (!isHere) continue;
        verifiedAttachments.push(attachment);
        if (getProviderAttachmentLimitError([...attached.values(), attachment])) continue;
        yield* documents.ensure(target);
        attached.set(file.name, attachment);
      }
      return { attached, verifiedAttachments };
    }),
  });
});

export const layer = Layer.effect(ReplyAttachments, make);
