import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  type MailCards,
  MailId,
  type ModelSelection,
  type OpenMailQuestion,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  TextGenerationError,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import type { MailMessageGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import * as Calls from "../../testkit/story/Calls.ts";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
import * as ServerConfig from "../config.ts";
import * as StillCopies from "../htmlRender/StillCopies.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as MailArrivals from "./MailArrivals.ts";
import {
  envelopeOf,
  key,
  layerMachine,
  layerNoScreener,
  mailId,
  overLink,
  setTime,
  untilMailIs,
} from "./Mailbox.testkit.ts";
import * as Mailbox from "./Mailbox.ts";
import * as MailFiles from "./MailFiles.ts";
import * as MailPush from "./MailPush.ts";
import * as MailStore from "./MailStore.ts";
import * as MailWriter from "./MailWriter.ts";
import * as OutboxStore from "./OutboxStore.ts";

const MAIL_ID = MailId.make("00000000-0000-4000-8000-000000000001");

const baseQuestion: OpenMailQuestion = {
  id: "deploy",
  header: "Staging",
  question: "Ship v2.4.0 to staging?",
  options: [
    { label: "Yes", value: "yes" },
    { label: "Hold", value: "hold" },
  ],
};

const baseMail = (overrides: Partial<MailWriter.MailToWrite> = {}): MailWriter.MailToWrite => ({
  id: MAIL_ID,
  kind: "decision",
  title: "v2.4.0 release",
  body: "Merged 12 PRs. See [14 contract checks](card:checks) and [Release prep](t3-thread://env-1/thread-1).",
  questions: [baseQuestion],
  ...overrides,
});

const unsupportedOp = (operation: string) =>
  Effect.fail(new TextGenerationError({ operation, detail: "unused in test" }));

const makeStubTextGeneration = (
  generateMailMessage: TextGeneration.TextGeneration["Service"]["generateMailMessage"],
) =>
  Layer.succeed(
    TextGeneration.TextGeneration,
    TextGeneration.TextGeneration.of({
      generateThreadRecord: () => unsupportedOp("generateThreadRecord"),
      generateMailMessage,
      generateTranscriptionPostProcessing: () =>
        unsupportedOp("generateTranscriptionPostProcessing"),
      generateCommitMessage: () => unsupportedOp("generateCommitMessage"),
      generatePrContent: () => unsupportedOp("generatePrContent"),
      generateBranchName: () => unsupportedOp("generateBranchName"),
      generateThreadTitle: () => unsupportedOp("generateThreadTitle"),
      generateReviewGuide: () => unsupportedOp("generateReviewGuide"),
    }),
  );

const makeWriterLayer = (
  textGenerationLayer: Layer.Layer<TextGeneration.TextGeneration>,
  settings?: Parameters<typeof ServerSettings.layerTest>[0],
) =>
  MailWriter.layer.pipe(
    Layer.provide(textGenerationLayer),
    Layer.provide(ServerSettings.layerTest(settings)),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mail-writer-test-" })),
    Layer.provide(NodeServices.layer),
  );

const makeStaticSnapshot = (snapshot: ServerProvider): ManagedServerProvider => ({
  resolveMaintenance: () =>
    Effect.succeed({ provider: snapshot.driver, packageName: null, update: null }),
  getSnapshot: Effect.succeed(snapshot),
  refresh: Effect.succeed(snapshot),
  streamChanges: Stream.empty,
  applyUsageLimits: () => Effect.void,
});

const makeProviderInstance = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly enabled: boolean;
  readonly reply: TextGenerationOperations.Runner;
}): ProviderInstance => ({
  instanceId: input.instanceId,
  driverKind: input.driver,
  continuationIdentity: { driverKind: input.driver, continuationKey: input.instanceId },
  displayName: undefined,
  enabled: input.enabled,
  snapshot: makeStaticSnapshot({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled,
    installed: true,
    status: input.enabled ? "ready" : "disabled",
    auth: { status: "authenticated" },
    version: null,
    checkedAt: "1970-01-01T00:00:00Z",
    models: [],
    slashCommands: [],
    skills: [],
  }),
  orchestrationAdapter: StubAdapter.make({
    key: input.instanceId,
    config: { driver: input.driver },
    calls: Calls.make(Quiescence.makeController().tracker),
    turns: new Map(),
  }),
  textGeneration: TextGenerationOperations.fromRunner("TestProvider", input.reply),
});

const makeRealTextGenerationLayer = (
  instances: ReadonlyArray<ProviderInstance>,
  settings?: Parameters<typeof ServerSettings.layerTest>[0],
) => {
  const settingsLayer = ServerSettings.layerTest(settings);
  const registryLayer = Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        ...empty,
        listInstances: Effect.succeed(instances),
        getInstance: (id) =>
          Effect.succeed(instances.find((instance) => instance.instanceId === id)),
      }),
    ),
  ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));
  const sourceControlLayer = Layer.effect(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    SourceControlProviderRegistry.makeWithProviders([]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer)),
        TestSourceControlHost.layer(),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-mail-writer-sc-" }),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return MailWriter.layer.pipe(
    Layer.provide(Layer.effect(TextGeneration.TextGeneration, TextGeneration.make)),
    Layer.provide(registryLayer),
    Layer.provide(
      TextGenerators.layer.pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unexpected http request")),
          ),
        ),
        Layer.provide(NodeServices.layer),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
    Layer.provide(sourceControlLayer),
    Layer.provide(ProviderInstallationGate.layer),
    Layer.provide(settingsLayer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mail-writer-real-" })),
    Layer.provide(NodeServices.layer),
  );
};

describe("MailWriter", () => {
  it.effect("follows antigravity neon, cursor neon, then T3 text generation with fallback", () =>
    Effect.gen(function* () {
      const antigravity = ProviderInstanceId.make("antigravity");
      const cursor = ProviderInstanceId.make("cursor");
      const codex = ProviderInstanceId.make("codex");
      const claude = ProviderInstanceId.make("claudeAgent");
      const attempted: Array<ModelSelection> = [];

      const instances = [
        makeProviderInstance({
          instanceId: antigravity,
          driver: ProviderDriverKind.make("antigravity"),
          enabled: false,
          reply: () => Effect.die("disabled antigravity should never be invoked"),
        }),
        makeProviderInstance({
          instanceId: cursor,
          driver: ProviderDriverKind.make("cursor"),
          enabled: true,
          reply: (request) => {
            attempted.push(request.modelSelection);
            return Effect.fail(
              new TextGenerationError({ operation: "generateMailMessage", detail: "refused" }),
            );
          },
        }),
        makeProviderInstance({
          instanceId: codex,
          driver: ProviderDriverKind.make("codex"),
          enabled: false,
          reply: () => Effect.die("disabled codex should fall back"),
        }),
        makeProviderInstance({
          instanceId: claude,
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          reply: (request) => {
            attempted.push(request.modelSelection);
            expect(request.prompt).not.toContain("card:checks");
            expect(request.prompt).not.toContain("t3-thread://env-1/thread-1");
            expect(request.prompt).toContain("[14 contract checks](link:card-1)");
            expect(request.prompt).toContain("[Release prep](link:thread-2)");
            return TextGenerationOperations.decodeJsonReply(
              request,
              "TestClaude",
              JSON.stringify({
                title: "Release v2.4.0 for staging",
                message:
                  "## Highlights\n- Offline draft sync ([14 contract checks](link:card-1)).\n- [Release prep](link:thread-2)",
              }),
            );
          },
        }),
      ];

      const written = yield* Effect.gen(function* () {
        const writer = yield* MailWriter.MailWriter;
        return yield* writer.write(baseMail());
      }).pipe(
        Effect.provide(
          makeRealTextGenerationLayer(instances, {
            textGenerationModelSelection: { instanceId: codex, model: "gpt-6-luna" },
          }),
        ),
      );

      expect(attempted).toEqual([
        { instanceId: cursor, model: "gemini-4-neon" },
        { instanceId: claude, model: "claude-haiku-5-5" },
      ]);
      expect(written).toEqual({
        title: "Release v2.4.0 for staging",
        message:
          "## Highlights\n- Offline draft sync ([14 contract checks](card:checks)).\n- [Release prep](t3-thread://env-1/thread-1)",
        writtenBy: "claudeAgent/claude-haiku-5-5",
      });
    }),
  );

  it.effect("prefers antigravity gemini-4-neon when ready", () =>
    Effect.gen(function* () {
      const seen: Array<MailMessageGenerationInput> = [];
      const written = yield* Effect.gen(function* () {
        const writer = yield* MailWriter.MailWriter;
        return yield* writer.write(baseMail());
      }).pipe(
        Effect.provide(
          makeWriterLayer(
            makeStubTextGeneration((input) => {
              seen.push(input);
              return Effect.succeed({
                title: "v2.4.0 staging release",
                message:
                  "Ships offline draft sync with [14 contract checks](link:card-1) and [Release prep](link:thread-2).",
                modelSelection: input.modelSelection,
              });
            }),
          ),
        ),
      );

      expect(seen).toHaveLength(1);
      expect(seen[0]?.modelSelection).toEqual({
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      });
      expect(seen[0]?.fallback).toBe(false);
      expect(seen[0]?.body).not.toContain("card:checks");
      expect(seen[0]?.body).not.toContain("t3-thread://env-1/thread-1");
      expect(seen[0]?.questions).toEqual([
        { header: "Staging", question: "Ship v2.4.0 to staging?" },
      ]);
      expect(JSON.stringify(seen[0])).not.toContain('"options"');
      expect(written).toEqual({
        title: "v2.4.0 staging release",
        message:
          "Ships offline draft sync with [14 contract checks](card:checks) and [Release prep](t3-thread://env-1/thread-1).",
        writtenBy: "antigravity/gemini-4-neon",
      });
    }),
  );

  it.effect("scrubs tokens, keys, and passwords before any text leaves the machine", () =>
    Effect.gen(function* () {
      const seen: Array<MailMessageGenerationInput> = [];
      const token = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
      const apiKey = ["sk", "live", "9876543210fedcba9876543210"].join("_");
      const password = "password=SuperSecretPass99!";
      const privateKey = [
        "-----BEGIN PRIVATE KEY-----",
        "MIIEvQIBADANBgkqhkiG9w0BAQEF",
        "-----END PRIVATE KEY-----",
      ].join("\n");
      const cards: MailCards = {
        checks: {
          title: `Checks using ${token}`,
          preview: {
            show: "bullets",
            note: `db ${password}`,
            badge: "14 / 14",
            bullets: [`Auth key ${apiKey} verified`],
          },
          full: {
            preset: "results",
            rows: [{ id: "r1", title: "Suite", state: "passed" }],
          },
        },
      };

      const written = yield* Effect.gen(function* () {
        const writer = yield* MailWriter.MailWriter;
        return yield* writer.write(
          baseMail({
            title: `Deploy key ${apiKey}`,
            body: [
              `GitHub token: ${token}`,
              `Stripe key: ${apiKey}`,
              `Database ${password}`,
              privateKey,
              "Keep [14 contract checks](card:checks) and [Prep](t3-thread://env-1/thread-42).",
            ].join("\n"),
            questions: [
              {
                ...baseQuestion,
                header: `Token ${token}`,
                question: `Rotate ${password}?`,
              },
            ],
            cards,
          }),
        );
      }).pipe(
        Effect.provide(
          makeWriterLayer(
            makeStubTextGeneration((input) => {
              seen.push(input);
              return Effect.succeed({
                title: "Rotate staging credentials",
                message: "See [14 contract checks](link:card-1) and [Prep](link:thread-2).",
                previews: { checks: ["Auth verified"] },
                modelSelection: input.modelSelection,
              });
            }),
          ),
        ),
      );

      expect(seen).toHaveLength(1);
      const serialized = JSON.stringify(seen[0]);
      expect(serialized).not.toContain(token);
      expect(serialized).not.toContain(apiKey);
      expect(serialized).not.toContain("SuperSecretPass99!");
      expect(serialized).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEF");
      expect(serialized).not.toContain("card:checks");
      expect(serialized).not.toContain("t3-thread://env-1/thread-42");
      expect(seen[0]?.body).toContain("[redacted]");
      expect(seen[0]?.body).toContain("[14 contract checks](link:card-1)");
      expect(seen[0]?.body).toContain("[Prep](link:thread-2)");
      expect(written?.message).toBe(
        "See [14 contract checks](card:checks) and [Prep](t3-thread://env-1/thread-42).",
      );
    }),
  );

  it.effect("passes only bullet-preview cards and keeps only known bullet card previews", () =>
    Effect.gen(function* () {
      const seen: Array<MailMessageGenerationInput> = [];
      const cards: MailCards = {
        checks: {
          title: "Contract checks",
          preview: {
            show: "bullets",
            badge: "14 / 14 passed",
            bullets: ["All 14 checks passed", "Zero schema changes"],
          },
          full: {
            preset: "results",
            rows: [{ id: "r1", title: "Contracts", state: "passed" }],
          },
        },
        shots: {
          title: "UI gallery",
          preview: {
            show: "pictures",
            pictures: ["today.png", "option-a.png"],
          },
          full: { preset: "gallery" },
        },
        topo: {
          title: "Topology",
          preview: {
            show: "drawing",
            html: "topo.html",
          },
          full: { preset: "html", file: "topo.html" },
        },
      };

      const written = yield* Effect.gen(function* () {
        const writer = yield* MailWriter.MailWriter;
        return yield* writer.write(baseMail({ cards }));
      }).pipe(
        Effect.provide(
          makeWriterLayer(
            makeStubTextGeneration((input) => {
              seen.push(input);
              return Effect.succeed({
                title: "Release v2.4.0",
                message:
                  "Summary with [14 contract checks](link:card-1) and [Release prep](link:thread-2).",
                previews: {
                  checks: ["- **14/14** passed", "Zero schema drift"],
                  shots: ["Should not appear"],
                  invented: ["Should not appear"],
                },
                modelSelection: input.modelSelection,
              });
            }),
          ),
        ),
      );

      expect(seen[0]?.cardPreviews).toEqual([
        {
          cardId: "checks",
          title: "Contract checks",
          badge: "14 / 14 passed",
          bullets: ["All 14 checks passed", "Zero schema changes"],
        },
      ]);
      expect(written).toEqual({
        title: "Release v2.4.0",
        message:
          "Summary with [14 contract checks](card:checks) and [Release prep](t3-thread://env-1/thread-1).",
        previews: {
          checks: ["**14/14** passed", "Zero schema drift"],
        },
        writtenBy: "antigravity/gemini-4-neon",
      });
    }),
  );

  it.effect("returns null on any failure or defect and never throws", () =>
    Effect.gen(function* () {
      let calls = 0;
      const written = yield* Effect.gen(function* () {
        const writer = yield* MailWriter.MailWriter;
        return yield* writer.write(baseMail());
      }).pipe(
        Effect.provide(
          makeWriterLayer(
            makeStubTextGeneration(() => {
              calls += 1;
              return calls === 1
                ? Effect.die(new Error("boom"))
                : Effect.fail(
                    new TextGenerationError({ operation: "generateMailMessage", detail: "down" }),
                  );
            }),
          ),
        ),
      );

      expect(calls).toBe(3);
      expect(written).toBeNull();
    }),
  );

  it.effect("stops immediately when interrupted by the caller's timeout", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      let calls = 0;

      const exit = yield* Effect.gen(function* () {
        const writer = yield* MailWriter.MailWriter;
        const fiber = yield* Effect.forkChild(writer.write(baseMail()));
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }).pipe(
        Effect.provide(
          makeWriterLayer(
            makeStubTextGeneration(() => {
              calls += 1;
              return Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid),
                ),
              );
            }),
          ),
        ),
      );

      yield* Deferred.await(interrupted);
      expect(calls).toBe(1);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }),
  );

  it.effect("receives draft cards from Mailbox and persists rewritten previews", () =>
    Effect.gen(function* () {
      const received: Array<MailMessageGenerationInput> = [];
      const cards: MailCards = {
        checks: {
          title: "14 contract checks",
          preview: {
            show: "bullets",
            bullets: ["14 passed, 0 failed", "Schema matches"],
          },
          full: {
            preset: "results",
            rows: [{ id: "schema", title: "Schema check", state: "passed" }],
          },
        },
      };
      const layerMailbox = Layer.mergeAll(Mailbox.layer, MailArrivals.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(MailStore.layer, MailFiles.layer, OutboxStore.layer)),
        Layer.provide(
          Layer.mergeAll(
            MailWriter.layer.pipe(
              Layer.provide(
                makeStubTextGeneration((input) => {
                  received.push(input);
                  return Effect.succeed({
                    title: "Checks are green",
                    message: "All [14 contract checks](link:card-1) passed.",
                    previews: {
                      checks: ["14/14 passed", "No schema changes"],
                    },
                    modelSelection: input.modelSelection,
                  });
                }),
              ),
            ),
            layerNoScreener,
            MailPush.layer,
            StillCopies.layerEmpty,
          ),
        ),
      );

      const detail = yield* Effect.gen(function* () {
        yield* setTime("10:00:00");
        return yield* Effect.gen(function* () {
          const mailbox = yield* Mailbox.Mailbox;
          const arrivals = yield* MailArrivals.MailArrivals;
          yield* arrivals.deliver({
            envelope: envelopeOf(mailId, {
              body: "See [14 contract checks](card:checks).",
              cards,
            }),
            key,
            arrivedOver: overLink,
          });
          yield* untilMailIs(mailbox, "open");
          return yield* mailbox.get({ mailId });
        }).pipe(Effect.provide(layerMailbox));
      }).pipe(Effect.provide(layerMachine));

      expect(received).toHaveLength(1);
      expect(received[0]?.cardPreviews).toEqual([
        {
          cardId: "checks",
          title: "14 contract checks",
          bullets: ["14 passed, 0 failed", "Schema matches"],
        },
      ]);
      expect(detail.written).toEqual({
        title: "Checks are green",
        message: "All [14 contract checks](card:checks) passed.",
        previews: {
          checks: ["14/14 passed", "No schema changes"],
        },
        writtenBy: "antigravity/gemini-4-neon",
      });
    }),
  );

  it.effect(
    "protects every link target before scrubbing and restores dated URLs and long card ids",
    () =>
      Effect.gen(function* () {
        const seen: Array<MailMessageGenerationInput> = [];
        const siteUrl = "https://sites.acme.dev/billing-gallery-2026-12-26-round-6-neon/";
        const longCard = "card:contract-checks-2026-12-26-round-2";
        const googleDoc =
          "https://docs.google.com/document/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit";
        const longContext =
          "t3-context://v1/review-comment/pull-request-finding-2026-12-26-abcdef0123456789";
        const dollarUrl = "https://acme.example/items/$1/$&/report (v2)";

        const written = yield* Effect.gen(function* () {
          const writer = yield* MailWriter.MailWriter;
          return yield* writer.write(
            baseMail({
              body: [
                `Gallery: [Gallery](${siteUrl})`,
                `Checks: [Checks](${longCard})`,
                `Spec: [Design doc](${googleDoc})`,
                `Note: [Comment](${longContext})`,
                `Pricing: [Report](<${dollarUrl}>)`,
              ].join("\n"),
            }),
          );
        }).pipe(
          Effect.provide(
            makeWriterLayer(
              makeStubTextGeneration((input) => {
                seen.push(input);
                return Effect.succeed({
                  title: "Billing gallery ready",
                  message: [
                    "Review [Gallery](link:1), [Checks](link:card-2), [Design doc](link:3),",
                    "[Comment](link:thread-4), and [Report](link:5).",
                  ].join(" "),
                  modelSelection: input.modelSelection,
                });
              }),
            ),
          ),
        );

        expect(seen).toHaveLength(1);
        const serialized = JSON.stringify(seen[0]);
        for (const target of [siteUrl, longCard, googleDoc, longContext, dollarUrl]) {
          expect(serialized).not.toContain(target);
        }
        expect(seen[0]?.body).not.toContain("[redacted]");
        expect(written?.message).toBe(
          [
            `Review [Gallery](${siteUrl}), [Checks](${longCard}), [Design doc](${googleDoc}),`,
            `[Comment](${longContext}), and [Report](<${dollarUrl}>).`,
          ].join(" "),
        );
      }),
  );

  it.effect(
    "rejects summaries that alter currency amounts, drop required links, or invent links",
    () =>
      Effect.gen(function* () {
        const moneyMail = baseMail({
          kind: "money",
          title: "Read replica upgrade",
          body: [
            "Offloading reports adds $420/month ($5,040/year), $1,847.63 setup, and $0.50 per backup.",
            "Annualized budget ceiling is $1,250,000.",
            "See [Cost](card:cost) and [Sizing](t3-thread://env-1/thread-9).",
          ].join("\n"),
          cards: {
            cost: {
              title: "Cost breakdown",
              preview: {
                show: "bullets",
                bullets: ["Compute: $365/month", "Storage: $55/month"],
              },
              full: {
                preset: "results",
                rows: [{ id: "compute", title: "Compute", state: "info", note: "$365/month" }],
              },
            },
          },
        });

        const runWithReply = (reply: {
          readonly title: string;
          readonly message: string;
          readonly previews?: Readonly<Record<string, ReadonlyArray<string>>>;
        }) =>
          Effect.gen(function* () {
            const writer = yield* MailWriter.MailWriter;
            return yield* writer.write(moneyMail);
          }).pipe(
            Effect.provide(
              makeWriterLayer(
                makeStubTextGeneration((input) =>
                  Effect.succeed({ ...reply, modelSelection: input.modelSelection }),
                ),
              ),
            ),
          );

        const good = yield* runWithReply({
          title: "Replica upgrade at 420 USD/month",
          message: [
            "Adds $420.00/month ($5040/year) — 2 nodes, $1,847.63 setup, 50 cents per backup, under $1.25M cap.",
            "Details: [Cost](link:card-1) · [Sizing](link:thread-2)",
          ].join("\n"),
          previews: { cost: ["Compute is $365/month", "Storage is $55/month"] },
        });
        expect(good).not.toBeNull();
        expect(good?.message).toContain("(card:cost)");
        expect(good?.message).toContain("(t3-thread://env-1/thread-9)");

        const rejectedCases = [
          // Wrong amount in message ($540 instead of $5,040)
          {
            title: "Replica upgrade",
            message: "Replica for $540/year. [Cost](link:card-1) [Sizing](link:thread-2)",
          },
          // Rounded amount ($1,850 / $1.85k instead of $1,847.63)
          {
            title: "Replica upgrade",
            message: "Setup costs ~$1,850. [Cost](link:card-1) [Sizing](link:thread-2)",
          },
          {
            title: "Replica upgrade",
            message: "Setup costs $1.85k. [Cost](link:card-1) [Sizing](link:thread-2)",
          },
          // Wrong currency symbol
          {
            title: "Replica upgrade",
            message: "Adds €420/month. [Cost](link:card-1) [Sizing](link:thread-2)",
          },
          // Invented amount with money unit words
          {
            title: "Replica upgrade",
            message: "Adds 500 dollars per month. [Cost](link:card-1) [Sizing](link:thread-2)",
          },
          // Wrong amount in title
          {
            title: "Replica upgrade for $400/month",
            message: "Adds $420/month. [Cost](link:card-1) [Sizing](link:thread-2)",
          },
          // Wrong amount in card preview bullet
          {
            title: "Replica upgrade",
            message: "Adds $420/month. [Cost](link:card-1) [Sizing](link:thread-2)",
            previews: { cost: ["Compute is $370/month"] },
          },
          // Dropped card link
          {
            title: "Replica upgrade",
            message: "Adds $420/month. [Sizing](link:thread-2)",
          },
          // Dropped thread link
          {
            title: "Replica upgrade",
            message: "Adds $420/month. [Cost](link:card-1)",
          },
          // Invented external link
          {
            title: "Replica upgrade",
            message:
              "Adds $420/month. [Cost](link:card-1) [Sizing](link:thread-2) [Other](https://evil.example)",
          },
          // Invented card or thread link
          {
            title: "Replica upgrade",
            message:
              "Adds $420/month. [Cost](link:card-1) [Sizing](link:thread-2) [Other](t3-thread://env-1/thread-99)",
          },
          // Unresolved placeholder
          {
            title: "Replica upgrade",
            message: "Adds $420/month. [Cost](link:card-1) [Sizing](link:thread-2) [Bad](link:99)",
          },
        ];

        for (const bad of rejectedCases) {
          expect(yield* runWithReply(bad)).toBeNull();
        }
      }),
  );

  it.effect("times out a hanging Neon provider in 25 s and moves on to Cursor within 90 s", () =>
    Effect.gen(function* () {
      const attempted: Array<ProviderInstanceId> = [];
      const antigravityStarted = yield* Deferred.make<void>();
      const fiber = yield* Effect.gen(function* () {
        const writer = yield* MailWriter.MailWriter;
        return yield* writer.write(baseMail());
      }).pipe(
        Effect.provide(
          makeWriterLayer(
            makeStubTextGeneration((input) => {
              attempted.push(input.modelSelection.instanceId);
              if (input.modelSelection.instanceId === ProviderInstanceId.make("antigravity")) {
                return Deferred.succeed(antigravityStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                );
              }
              return Effect.succeed({
                title: "v2.4.0 staging release",
                message: "See [Checks](link:card-1) and [Prep](link:thread-2).",
                modelSelection: input.modelSelection,
              });
            }),
          ),
        ),
        Effect.forkChild,
      );

      yield* Deferred.await(antigravityStarted);
      yield* TestClock.adjust("25 seconds");
      const written = yield* Fiber.join(fiber);

      expect(attempted).toEqual([
        ProviderInstanceId.make("antigravity"),
        ProviderInstanceId.make("cursor"),
      ]);
      expect(written?.writtenBy).toBe("cursor/gemini-4-neon");
    }),
  );

  it.effect("fits all three hanging attempts inside Mailbox's 90 s budget", () =>
    Effect.gen(function* () {
      let calls = 0;
      const started = [
        yield* Deferred.make<void>(),
        yield* Deferred.make<void>(),
        yield* Deferred.make<void>(),
      ];
      const fiber = yield* Effect.gen(function* () {
        const writer = yield* MailWriter.MailWriter;
        return yield* writer.write(baseMail());
      }).pipe(
        Effect.provide(
          makeWriterLayer(
            makeStubTextGeneration(() => {
              const signal = started[calls];
              calls += 1;
              return signal
                ? Deferred.succeed(signal, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.never;
            }),
          ),
        ),
        Effect.forkChild,
      );

      yield* Deferred.await(started[0]!);
      yield* TestClock.adjust("25 seconds");
      yield* Deferred.await(started[1]!);
      yield* TestClock.adjust("25 seconds");
      yield* Deferred.await(started[2]!);
      yield* TestClock.adjust("35 seconds");
      const written = yield* Fiber.join(fiber);

      expect(calls).toBe(3);
      expect(written).toBeNull();
    }),
  );

  it.effect(
    "omits cards past the 12,000-character preview budget and drops invented bullets for them",
    () =>
      Effect.gen(function* () {
        const seen: Array<MailMessageGenerationInput> = [];
        const cards: MailCards = {
          kept: {
            title: "Kept checks",
            preview: { show: "bullets", bullets: ["Check passed on staging. ".repeat(480)] },
            full: { preset: "results", rows: [{ id: "r1", title: "One", state: "passed" }] },
          },
          cut: {
            title: "Cut checks",
            preview: { show: "bullets", bullets: ["Extra check details. ".repeat(50)] },
            full: { preset: "results", rows: [{ id: "r2", title: "Two", state: "passed" }] },
          },
        };

        const written = yield* Effect.gen(function* () {
          const writer = yield* MailWriter.MailWriter;
          return yield* writer.write(
            baseMail({ body: "See [Kept](card:kept) and [Cut](card:cut).", cards }),
          );
        }).pipe(
          Effect.provide(
            makeWriterLayer(
              makeStubTextGeneration((input) => {
                seen.push(input);
                return Effect.succeed({
                  title: "Checks ready",
                  message: "See [Kept](link:card-1) and [Cut](link:card-2).",
                  previews: {
                    kept: ["Passed"],
                    cut: ["Should be dropped"],
                  },
                  modelSelection: input.modelSelection,
                });
              }),
            ),
          ),
        );

        expect(seen[0]?.cardPreviews?.map((card) => card.cardId)).toEqual(["kept"]);
        expect(written?.previews).toEqual({ kept: ["Passed"] });
      }),
  );
});
