// oxlint-disable effecttsgo/node-builtin-import -- Local eval reads fixture files and launches its test driver.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * One caret state: a fixture file with the rest of one line not typed yet, the caret at the
 * cut. The model should write what was cut. Jump cases instead change the file elsewhere and
 * expect the edit that change calls for.
 */
export interface EditPredictionCase {
  readonly id: string;
  /** Workspace-relative, under fixtures/. */
  readonly path: string;
  readonly text: string;
  /** Zero-based. */
  readonly caret: { readonly line: number; readonly character: number };
  /** The caret line as the author wrote it, or for a jump the line the edit should produce. */
  readonly expectedLine: string;
  /** Zero-based line the expected edit lands on (the caret's, unless a jump). */
  readonly expectedAt: number;
  readonly kind: "line" | "jump";
}

export const FIXTURES = NodePath.join(import.meta.dirname, "fixtures");
const FILES = ["shop/payments.tsp", "shop/orders.tsp", "shop/menu.tsp"];
const PER_FILE = 18;

const isCode = (line: string) => {
  const trimmed = line.trim();
  return trimmed.length >= 14 && !trimmed.startsWith("/*") && !trimmed.startsWith("@");
};

/** Cut after the token nearest 40% of the line, so some of it is typed and most is left. */
const cutAt = (line: string) => {
  const indent = line.length - line.trimStart().length;
  const target = indent + Math.floor((line.length - indent) * 0.4);
  const breaks = [...line.matchAll(/[\s(.,]/g)].map((match) => (match.index ?? 0) + 1);
  return breaks
    .filter((index) => index > indent)
    .reduce(
      (best, index) => (Math.abs(index - target) < Math.abs(best - target) ? index : best),
      target,
    );
};

function lineCases(path: string): Array<EditPredictionCase> {
  const original = NodeFS.readFileSync(NodePath.join(FIXTURES, path), "utf8");
  const lines = original.split("\n");
  const candidates = lines.flatMap((line, index) => (isCode(line) ? [index] : []));
  const step = Math.max(1, candidates.length / PER_FILE);
  const picked = Array.from(
    { length: Math.min(PER_FILE, candidates.length) },
    (_, n) => candidates[Math.floor(n * step)] as number,
  );
  return picked.map((index) => {
    const line = lines[index] as string;
    const cut = cutAt(line);
    const text = [...lines.slice(0, index), line.slice(0, cut), ...lines.slice(index + 1)].join(
      "\n",
    );
    return {
      id: `${path.replace(/[/.]/g, "-")}-L${index + 1}`,
      path,
      text,
      caret: { line: index, character: cut },
      expectedLine: line,
      expectedAt: index,
      kind: "line" as const,
    };
  });
}

/** A change whose other half is somewhere else in the file: the next edit is a jump. */
function jumpCases(): Array<EditPredictionCase> {
  const payments = NodeFS.readFileSync(NodePath.join(FIXTURES, "shop/payments.tsp"), "utf8");
  const lines = payments.split("\n");
  const enumLine = lines.findIndex((line) => line.includes("Wallet(provider"));
  const withCrypto = [
    ...lines.slice(0, enumLine + 1),
    "    Crypto(wallet: str)",
    ...lines.slice(enumLine + 1),
  ];
  const lastArm = withCrypto.findIndex((line) => line.includes("applePay.charge"));
  const orders = NodeFS.readFileSync(NodePath.join(FIXTURES, "shop/orders.tsp"), "utf8").split(
    "\n",
  );
  const subtotalSig = orders.findIndex((line) => line.startsWith("function subtotal"));
  const renamed = orders.map((line, index) =>
    index === subtotalSig ? line.replace("order: Order", "o: Order") : line,
  );
  const menu = NodeFS.readFileSync(NodePath.join(FIXTURES, "shop/menu.tsp"), "utf8").split("\n");
  const sizeLine = menu.findIndex((line) => line.startsWith("enum Size"));
  const withHuge = menu.map((line, index) =>
    index === sizeLine ? line.replace("Large = 16 }", "Large = 16, Huge = 20 }") : line,
  );
  const largeArm = withHuge.findIndex((line) => line.includes('.Large => "large"'));
  return [
    {
      id: "jump-new-enum-variant-needs-its-arm",
      path: "shop/payments.tsp",
      text: withCrypto.join("\n"),
      caret: { line: enumLine + 1, character: "    Crypto(wallet: str)".length },
      expectedLine: "        Method.Crypto(let wallet) =>",
      expectedAt: lastArm + 1,
      kind: "jump",
    },
    {
      id: "jump-renamed-parameter-its-use",
      path: "shop/orders.tsp",
      text: renamed.join("\n"),
      caret: {
        line: subtotalSig,
        character: (renamed[subtotalSig] as string).indexOf("o: Order") + 1,
      },
      expectedLine: "    o.lines |> map(line => line.price * line.qty) |> sum",
      expectedAt: subtotalSig + 1,
      kind: "jump",
    },
    {
      id: "jump-new-size-needs-its-label",
      path: "shop/menu.tsp",
      text: withHuge.join("\n"),
      caret: { line: sizeLine, character: (withHuge[sizeLine] as string).indexOf("Huge = 20") + 9 },
      expectedLine: '        .Huge => "huge",',
      expectedAt: largeArm + 1,
      kind: "jump",
    },
  ];
}

export const editPredictionCases: ReadonlyArray<EditPredictionCase> = [
  ...FILES.flatMap(lineCases),
  ...jumpCases(),
];
