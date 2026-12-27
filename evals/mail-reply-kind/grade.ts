import * as Schema from "effect/Schema";

const Kind = Schema.Literals(["answer", "chat"]);
export const routes = ["proxy", "t3", "blind"] as const;

export const Row = Schema.Struct({
  id: Schema.String,
  stage: Schema.Literals(["draft", "final"]),
  model: Schema.String,
  route: Schema.Literals(routes),
  sample: Schema.Int,
  expected: Kind,
  verdict: Schema.NullOr(Kind),
  error: Schema.NullOr(Schema.String),
  latencyMs: Schema.Number,
  tokens: Schema.NullOr(Schema.Struct({ input: Schema.Number, output: Schema.Number })),
});
export type Row = typeof Row.Type;

export function verdictOf(text: string): Row["verdict"] {
  const word = text.trim().toLowerCase();
  return word === "chat" || word === "answer" ? word : null;
}

export function grade(rows: ReadonlyArray<Row>) {
  const chats = rows.filter((row) => row.expected === "chat");
  const answers = rows.filter((row) => row.expected === "answer");
  const byCase = Array.from(Map.groupBy(rows, (row) => row.id).values());
  const passed = byCase.filter(
    (samples) => samples.filter((row) => row.verdict === row.expected).length > samples.length / 2,
  );
  return {
    cases: byCase.length,
    passed: passed.length,
    chats: chats.length,
    dismissed: chats.filter((row) => row.verdict === "answer").length,
    answers: answers.length,
    kept: answers.filter((row) => row.verdict === "chat").length,
    missing: rows.filter((row) => row.verdict === null).length,
  };
}

export function draftComparison(rows: ReadonlyArray<Row>) {
  const finals = new Map(
    rows.filter((row) => row.stage === "final").map((row) => [rowKey(row), row]),
  );
  const drafts = rows.filter((row) => row.stage === "draft");
  let comparable = 0;
  let unchanged = 0;
  let correctForFinal = 0;
  let prematureDismissals = 0;
  for (const draft of drafts) {
    const final = finals.get(rowKey({ ...draft, stage: "final" }));
    if (!final || draft.verdict === null) continue;
    if (draft.verdict === final.expected) correctForFinal++;
    if (draft.verdict === "answer" && final.expected === "chat") prematureDismissals++;
    if (final.verdict === null) continue;
    comparable++;
    if (draft.verdict === final.verdict) unchanged++;
  }
  return { drafts: drafts.length, comparable, unchanged, correctForFinal, prematureDismissals };
}

export function costAndLatency(rows: ReadonlyArray<Row>) {
  const times = rows
    .filter((row) => row.verdict !== null)
    .map((row) => row.latencyMs)
    .sort((a, b) => a - b);
  const middle = Math.floor(times.length / 2);
  const median = times.length % 2 ? times[middle]! : (times[middle - 1]! + times[middle]!) / 2;
  const usage = rows.flatMap((row) => row.tokens ?? []);
  const input = usage.reduce((sum, tokens) => sum + tokens.input, 0);
  const output = usage.reduce((sum, tokens) => sum + tokens.output, 0);
  return {
    timed: times.length,
    median: times.length ? Math.round(median) : null,
    p90: times.length ? Math.round(times[Math.ceil(times.length * 0.9) - 1]!) : null,
    max: times.length ? Math.round(times.at(-1)!) : null,
    inUndo: times.filter((time) => time < 10_000).length,
    metered: usage.length,
    input,
    output,
    daily: usage.length ? Math.round(((input + output) * 400) / usage.length) : null,
  };
}

export function rowKey(row: Pick<Row, "id" | "stage" | "sample" | "model" | "route">) {
  return JSON.stringify([row.id, row.stage, row.sample, row.model, row.route]);
}

export function summary(rows: ReadonlyArray<Row>) {
  const lines = [
    "| Model | Route | Stage | Cases passed | Chat dismissed | Answer kept | No verdict |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: |",
  ];
  const times = [
    "| Model | Route | Timed | Median ms | p90 ms | Max ms | Under 10 s | Metered | Total tokens | Mean in/out | Tokens per 400 |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  const drafts: Array<string> = [];
  const misses: Array<string> = [];
  const groups = Map.groupBy(rows, (row) => JSON.stringify([row.model, row.route]));
  for (const group of groups.values()) {
    const { model, route } = group[0]!;
    for (const stage of ["final", "draft"] as const) {
      const samples = group.filter((row) => row.stage === stage);
      if (samples.length === 0) continue;
      const g = grade(samples);
      lines.push(
        `| ${model} | ${route} | ${stage} | ${g.passed}/${g.cases} | ${g.dismissed}/${g.chats} | ${g.kept}/${g.answers} | ${g.missing}/${samples.length} |`,
      );
      for (const [id, attempts] of Map.groupBy(samples, (row) => row.id)) {
        const wrong = attempts.filter((row) => row.verdict !== row.expected);
        if (!wrong.length) continue;
        const outcomes = wrong.map((row) => row.verdict ?? row.error);
        misses.push(
          `- ${model} (${route}) ${id} ${stage} expected ${attempts[0]!.expected}, got ${outcomes.join(", ")} in ${wrong.length}/${attempts.length} attempts.`,
        );
      }
    }
    const t = costAndLatency(group);
    const mean = t.metered
      ? `${(t.input / t.metered).toFixed(1)}/${(t.output / t.metered).toFixed(1)}`
      : "–";
    times.push(
      `| ${model} | ${route} | ${t.timed}/${group.length} | ${t.median ?? "–"} | ${t.p90 ?? "–"} | ${t.max ?? "–"} | ${t.inUndo}/${group.length} | ${t.metered}/${group.length} | ${t.metered ? t.input + t.output : "–"} | ${mean} | ${t.daily ?? "–"} |`,
    );
    const d = draftComparison(group);
    if (d.drafts) {
      drafts.push(
        `- ${model} (${route}) kept the same verdict in ${d.unchanged}/${d.comparable} complete pairs. The draft verdict matched the final label in ${d.correctForFinal}/${d.drafts}. Reusing it would have dismissed ${d.prematureDismissals} final chats.`,
      );
    }
  }
  return [
    ...lines,
    "",
    ...times,
    "",
    "Cost uses proxy quota. Timing includes only valid verdicts. Errors and missing usage are counted separately.",
    "",
    ...drafts,
    "",
    "## Disagreements and failures",
    "",
    ...(misses.length ? misses : ["None."]),
    "",
  ].join("\n");
}
