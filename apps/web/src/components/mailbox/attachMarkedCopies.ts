import {
  type CommentedMailPicture,
  commentedMailPictures,
  withoutMarkedCopies,
} from "@t3tools/client-runtime/mail-pins";
import {
  getProviderAttachmentLimitError,
  type MailFile,
  type MailMessageView,
  type MailReply,
} from "@t3tools/contracts";

const COPIES_AT_ONCE = 3;

interface MarkedCopyTools {
  readonly draw: (picture: CommentedMailPicture) => Promise<File | null>;
  readonly upload: (file: File) => Promise<MailFile>;
}

const freeName = (name: string, taken: ReadonlySet<string>) => {
  const dot = name.lastIndexOf(".");
  const [base, extension] = [name.slice(0, dot), name.slice(dot)];
  let free = name;
  for (let copy = 2; taken.has(free); copy += 1) {
    const ending = `-${copy}${extension}`;
    free = `${base.slice(0, 255 - ending.length)}${ending}`;
  }
  return free;
};

const asAttachment = ({ mimeType, bytes }: Pick<MailFile, "mimeType" | "bytes">) => ({
  type: mimeType.startsWith("image/") ? "image" : "file",
  mimeType,
  sizeBytes: bytes,
});

const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

export async function attachMarkedCopies(
  messages: ReadonlyArray<MailMessageView>,
  reply: MailReply,
  { draw, upload }: MarkedCopyTools,
  signal: AbortSignal,
): Promise<MailReply> {
  const plain = withoutMarkedCopies(messages, reply);
  const pictures = commentedMailPictures(messages, plain.comments).filter(
    ({ source }) => source.state === "here",
  );
  const taken = new Set(plain.files.map(({ name }) => name));
  const reserved = new Set(plain.files.map(asAttachment));
  const copies = new Map<CommentedMailPicture, MailFile>();

  const attach = async (picture: CommentedMailPicture) => {
    const drawn = await draw(picture);
    if (drawn === null || signal.aborted) return;
    const size = asAttachment({ mimeType: drawn.type, bytes: drawn.size });
    if (getProviderAttachmentLimitError([...reserved, size]) !== undefined) return;
    const name = freeName(drawn.name, taken);
    taken.add(name);
    reserved.add(size);
    const file = name === drawn.name ? drawn : new File([drawn], name, { type: drawn.type });
    await upload(file).then(
      (uploaded) => copies.set(picture, uploaded),
      () => reserved.delete(size),
    );
  };

  const queue = pictures.values();
  const work = async () => {
    for (const picture of queue) {
      if (signal.aborted) return;
      await attach(picture).catch(() => undefined);
    }
  };
  await Promise.race([Promise.all(Array.from({ length: COPIES_AT_ONCE }, work)), aborted(signal)]);

  const ready = pictures.flatMap((picture) => {
    const copy = copies.get(picture);
    return copy === undefined ? [] : [{ picture, copy }];
  });
  return {
    ...plain,
    files: [...plain.files, ...ready.map(({ copy }) => copy)],
    comments: plain.comments.map((comment) => {
      const { seq, on } = comment;
      if (on.what !== "picture") return comment;
      const marked = ready.find(({ picture }) => picture.seq === seq && picture.file === on.file);
      return marked === undefined
        ? comment
        : { ...comment, on: { ...on, marked: marked.copy.name } };
    }),
  };
}
