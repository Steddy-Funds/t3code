#!/usr/bin/env node
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { MailWritten, ProviderInstanceId, TextGenerationError } from "@t3tools/contracts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import * as ServerConfig from "../../apps/server/src/config.ts";
import * as MailWriter from "../../apps/server/src/mailbox/MailWriter.ts";
import * as ServerSettings from "../../apps/server/src/serverSettings.ts";
import * as TextGeneration from "../../apps/server/src/textGeneration/TextGeneration.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { mailWriterEvalCases } from "./cases.ts";
import { gradeMailWritten } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", multiple: true },
    case: { type: "string", multiple: true },
    baseline: { type: "string" },
    samples: { type: "string", default: "3" },
  },
});

const outDirectory = values.out;
const models = values.model?.length ? values.model : ["gemini-4-neon"];
const samples = Number(values.samples);

if (!outDirectory || !Number.isSafeInteger(samples) || samples < 1) {
  throw new Error(
    "Use --out <directory> [--model <id>] [--case <id>] [--samples <count>] [--baseline <results.json>].",
  );
}

for (const id of values.case ?? []) {
  if (!mailWriterEvalCases.some((entry) => entry.id === id)) {
    throw new Error(
      `Unknown --case ${id}. Available cases: ${mailWriterEvalCases.map((entry) => entry.id).join(", ")}`,
    );
  }
}

const selectedCases = values.case?.length
  ? mailWriterEvalCases.filter((entry) => values.case!.includes(entry.id))
  : mailWriterEvalCases;

const ResultRow = Schema.Struct({
  id: Schema.String,
  model: Schema.String,
  sample: Schema.Number,
  latencyMs: Schema.Number,
  written: Schema.NullOr(MailWritten),
  passed: Schema.Boolean,
  problems: Schema.Array(Schema.String),
});
type ResultRow = typeof ResultRow.Type;

const ChatCompletion = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      message: Schema.Struct({
        content: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    }),
  ),
});

const decodeResults = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ResultRow)));
const decodeCompletion = Schema.decodeUnknownEffect(Schema.fromJsonString(ChatCompletion));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const resolveProxy = (): {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
} => {
  const baseUrl = process.env.CLIPROXYAPI_BASE_URL?.trim();
  if (baseUrl) {
    const apiKey = process.env.CLIPROXYAPI_API_KEY?.trim();
    return {
      url: baseUrl.replace(/\/+$/u, ""),
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    };
  }
  return proxyConfig();
};

const makeProxyTextGenerationLayer = (proxy: ReturnType<typeof resolveProxy>, model: string) =>
  Layer.effect(
    TextGeneration.TextGeneration,
    Effect.gen(function* () {
      const http = (yield* HttpClient.HttpClient).pipe(
        HttpClient.retryTransient({
          retryOn: "errors-and-responses",
          schedule: Schedule.exponential("2 seconds"),
          times: 3,
        }),
      );
      const runner: TextGenerationOperations.Runner = Effect.fn("MailWriterEval.proxyRun")(
        function* (request) {
          const response = yield* HttpClientRequest.post(`${proxy.url}/chat/completions`).pipe(
            HttpClientRequest.setHeaders(proxy.headers),
            HttpClientRequest.bodyJson({
              model: request.modelSelection.model,
              messages: [{ role: "user", content: request.prompt }],
            }),
            Effect.flatMap(http.execute),
            Effect.mapError(
              (cause) =>
                new TextGenerationError({
                  operation: request.operation,
                  detail: "CLIProxyAPI request failed.",
                  cause,
                }),
            ),
          );
          const body = yield* response.text.pipe(
            Effect.mapError(
              (cause) =>
                new TextGenerationError({
                  operation: request.operation,
                  detail: "Failed to read CLIProxyAPI response.",
                  cause,
                }),
            ),
          );
          if (response.status < 200 || response.status >= 300) {
            return yield* new TextGenerationError({
              operation: request.operation,
              detail: `CLIProxyAPI returned HTTP ${response.status}: ${body.slice(0, 200)}`,
            });
          }
          const parsed = yield* decodeCompletion(body).pipe(
            Effect.mapError(
              (cause) =>
                new TextGenerationError({
                  operation: request.operation,
                  detail: "CLIProxyAPI returned unreadable completion JSON.",
                  cause,
                }),
            ),
          );
          const content = parsed.choices[0]?.message.content?.trim() ?? "";
          if (!content) {
            return yield* new TextGenerationError({
              operation: request.operation,
              detail: "CLIProxyAPI returned empty completion text.",
            });
          }
          return yield* TextGenerationOperations.decodeJsonReply(request, "CLIProxyAPI", content);
        },
      );
      const operations = TextGenerationOperations.fromRunner("CLIProxyAPI", runner);
      return TextGeneration.TextGeneration.of({
        ...operations,
        generateMailMessage: Effect.fn("MailWriterEval.generateMailMessage")(function (input) {
          return input.fallback === false
            ? Effect.fail(
                new TextGenerationError({
                  operation: "generateMailMessage",
                  detail: "Skipped in eval to route once through CLIProxyAPI.",
                }),
              )
            : operations.generateMailMessage({
                ...input,
                modelSelection: { instanceId: ProviderInstanceId.make("cliproxyapi"), model },
              });
        }),
      });
    }),
  );

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baselineRows = values.baseline
      ? yield* fs.readFileString(values.baseline).pipe(Effect.flatMap(decodeResults))
      : [];

    if (values.baseline) {
      for (const model of models) {
        for (const entry of selectedCases) {
          for (let sample = 1; sample <= samples; sample++) {
            const found = baselineRows.some(
              (row) => row.id === entry.id && row.model === model && row.sample === sample,
            );
            if (!found) {
              return yield* Effect.die(
                new Error(`Baseline is missing ${entry.id} (${model}, sample ${sample}).`),
              );
            }
          }
        }
      }
    }

    const proxy = resolveProxy();
    const results: Array<ResultRow> = [];
    const review: Array<unknown> = [];
    const answerKey: Array<unknown> = [];

    for (const model of models) {
      const writerLayer = MailWriter.layer.pipe(
        Layer.provide(makeProxyTextGenerationLayer(proxy, model)),
        Layer.provide(
          ServerSettings.layerTest({
            textGenerationModelSelection: {
              instanceId: ProviderInstanceId.make("cliproxyapi"),
              model,
            },
          }),
        ),
      );
      const modelRows = yield* Effect.gen(function* () {
        const writer = yield* MailWriter.MailWriter;
        const rows: Array<ResultRow> = [];
        for (const entry of selectedCases) {
          for (let sample = 1; sample <= samples; sample++) {
            const [elapsed, written] = yield* writer.write(entry.mail).pipe(Effect.timed);
            const grade = gradeMailWritten(entry, written);
            const row: ResultRow = {
              id: entry.id,
              model,
              sample,
              latencyMs: Duration.toMillis(elapsed),
              written,
              passed: grade.passed,
              problems: [...grade.problems],
            };
            rows.push(row);
            yield* Effect.log(
              `${model} ${entry.id} #${sample}: ${row.passed ? "PASS" : `FAIL (${row.problems.join("; ")})`}`,
            );
            const previous = baselineRows.find(
              (candidate) =>
                candidate.id === entry.id &&
                candidate.model === model &&
                candidate.sample === sample,
            );
            if (previous) {
              const newFirst = yield* Random.nextBoolean;
              review.push({
                id: entry.id,
                model,
                sample,
                source: entry.source,
                rubric: entry.rubric,
                A: newFirst ? row.written : previous.written,
                B: newFirst ? previous.written : row.written,
                preferred: "",
              });
              answerKey.push({
                id: entry.id,
                model,
                sample,
                candidate: newFirst ? "A" : "B",
              });
            } else {
              review.push({
                id: entry.id,
                model,
                sample,
                source: entry.source,
                rubric: entry.rubric,
                written: row.written,
                passed: row.passed,
                problems: row.problems,
              });
            }
          }
        }
        return rows;
      }).pipe(Effect.provide(writerLayer));
      results.push(...modelRows);
    }

    const summaryLines = [
      "| model | cases passed | sample passes | avg latency (ms) |",
      "|---|---|---|---|",
    ];
    for (const model of models) {
      const own = results.filter((row) => row.model === model);
      const caseVerdicts = selectedCases.map((entry) => {
        const entryRows = own.filter((row) => row.id === entry.id);
        const passes = entryRows.filter((row) => row.passed).length;
        return { id: entry.id, passed: passes > entryRows.length / 2 };
      });
      const casesPassed = caseVerdicts.filter((verdict) => verdict.passed).length;
      const samplePasses = own.filter((row) => row.passed).length;
      const avgLatency =
        own.length === 0
          ? 0
          : Math.round(own.reduce((total, row) => total + row.latencyMs, 0) / own.length);
      summaryLines.push(
        `| ${model} | ${casesPassed}/${selectedCases.length} | ${samplePasses}/${own.length} | ${avgLatency} |`,
      );
      const failedCases = caseVerdicts
        .filter((verdict) => !verdict.passed)
        .map((verdict) => verdict.id);
      if (failedCases.length > 0) {
        summaryLines.push(`| failed: ${failedCases.join(", ")} | | | |`);
      }
    }
    const summary = `${summaryLines.join("\n")}\n`;

    yield* fs.makeDirectory(outDirectory, { recursive: true });
    yield* fs.writeFileString(path.join(outDirectory, "results.json"), yield* encodeJson(results));
    yield* fs.writeFileString(path.join(outDirectory, "review.json"), yield* encodeJson(review));
    if (values.baseline) {
      yield* fs.writeFileString(
        path.join(outDirectory, "answer-key.json"),
        yield* encodeJson(answerKey),
      );
    }
    yield* fs.writeFileString(path.join(outDirectory, "summary.md"), summary);
    yield* Effect.log(summary);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-mail-writer-eval-" }).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
      ),
    ),
    Effect.scoped,
  ),
);
