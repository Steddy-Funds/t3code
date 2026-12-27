import {
  CommandId,
  EnvironmentId,
  QuoteContextRecord,
  type FireInput,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as Fire from "./Fire.ts";
import * as FireRecent from "./FireRecent.ts";

export const here = EnvironmentId.make("env-local");
export const instanceId = ProviderInstanceId.make("codex");
export const model = { instanceId, model: "project-model" };
export const router = { instanceId, model: "routing-model" };
const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  model: model.model,
  capabilities: CodexProviderCapabilities,
  cwd: "/tmp",
  turns: [],
});
export const baseLayer = (
  signedMessagesOnly = false,
  environmentDescriptor = descriptorOf(here, "Local"),
  useRouter = true,
) =>
  McpToolkitSupport.makeMcpTestBaseLayer({
    name: "fire",
    environmentDescriptor,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
    settings: {
      signedMessagesOnly,
      defaultModelSelection: model,
      defaultRuntimeMode: "approval-required",
      ...(useRouter && { fire: { modelSelection: router } }),
    },
  });
export const testLayer = (
  signedMessagesOnly = false,
  descriptor = descriptorOf(here, "Local"),
  useRouter = true,
) =>
  Layer.merge(Fire.layer, FireRecent.layer).pipe(
    Layer.provideMerge(DocumentText.layer),
    Layer.provideMerge(baseLayer(signedMessagesOnly, descriptor, useRouter)),
    Layer.provide(Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost")),
  );
export const fireInput = (
  id = "one",
  text = "  Please check the export.\r\n  Keep this line.\n",
): FireInput => ({
  commandId: CommandId.make(`send-${id}`),
  threadId: ThreadId.make(`fire-${id}`),
  messageId: MessageId.make(`message-${id}`),
  text,
  firedAt: "2026-01-01T01:02:03.456Z",
  attachments: [],
});

export const startTarget = Effect.fn("test.startTarget")(function* (
  sourceId: ThreadId,
  id = "chosen",
) {
  const threads = yield* ThreadManagementService;
  const source = yield* threads.getThreadShell(sourceId);
  const result = yield* (yield* ThreadLaunchService).launch({
    projectId: source!.projectId,
    threadId: ThreadId.make(id),
    commandId: CommandId.make(`start-${id}`),
    title: "Chosen thread",
    titleRenamed: true,
    modelSelection: model,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
    createdBy: "user",
    creationSource: "web",
  });
  return result.threadId;
});
export const readDelivery = Effect.fn("test.readDelivery")(function* (
  threadId: ThreadId,
  index = 0,
) {
  const thread = yield* (yield* ThreadManagementService).getThreadShell(threadId);
  return thread!.fired!.deliveries[index]!;
});
export const decodeQuoteRecord = Schema.decodeUnknownSync(QuoteContextRecord);

export const awaitDelivery = Effect.fn("test.awaitDelivery")(function* (
  threadId: ThreadId,
  state: "sent" | "failed" | "moved",
) {
  const orchestrator = yield* OrchestratorV2;
  yield* orchestrator.streamDomainEventsFrom(0).pipe(
    Stream.filter(
      (event) =>
        event.type === "thread.metadata-updated" &&
        event.threadId === threadId &&
        event.payload.fired?.deliveries.some((delivery) => delivery.state === state) === true,
    ),
    Stream.runHead,
  );
});
