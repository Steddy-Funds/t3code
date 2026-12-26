export interface MessagePart {
  readonly at: number;
  readonly text: string;
  readonly isQuoted: boolean;
}

const LABEL = /(⟦[^⟦⟧\n]*⟧?)/u;

export function messageParts(message: string): ReadonlyArray<MessagePart> {
  const lines = message.split(/(?<=\n)/u);
  const parts: MessagePart[] = [];
  let at = 0;
  let isInQuestion = false;
  lines.forEach((line, index) => {
    const asks = line.startsWith("Q:");
    if (asks) isInQuestion = lines.slice(index + 1).some((later) => later.startsWith("A:"));
    if (line.startsWith("A:")) isInQuestion = false;
    const isQuotedLine = asks || isInQuestion || line.startsWith(">");
    for (const text of isQuotedLine ? [line] : line.split(LABEL)) {
      if (text === "") continue;
      parts.push({ at, text, isQuoted: isQuotedLine || text.startsWith("⟦") });
      at += text.length;
    }
  });
  return parts;
}
