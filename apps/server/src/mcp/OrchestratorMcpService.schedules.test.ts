import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  Signer,
  ThreadId,
} from "@t3tools/contracts";
import { buildSignedBytes } from "@t3tools/shared/signedText";
import {
  generateThrowawayKey,
  signBytesWithOpenPgp,
} from "@t3tools/shared/signatureVerify.testkit";
import * as Effect from "effect/Effect";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as IdentityRoster from "../identity/IdentityRoster.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const environment = descriptorOf("schedule-test", "Schedule test");

const layerCore = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-schedules-test-",
  name: "mcp-schedules-test",
  environmentDescriptor: environment,
});

const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId: ProjectId.make("project"),
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = Schedules.ScheduledTaskService.of({
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    });
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, enabled: false }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layerCore)),
);

it.effect("MCP updateScheduledTask drops an existing prompt signature", () =>
  Effect.gen(function* () {
    const roster = yield* IdentityRoster.IdentityRoster;
    const schedules = yield* Schedules.ScheduledTaskService;
    const keypair = yield* Effect.promise(() =>
      generateThrowawayKey("Morgan Reed", "mreed@acme.test", "2026-01-01T00:00:00.000Z"),
    );
    yield* roster.pinFirst({
      person: "Morgan Reed",
      github: ["mreed-acme"],
      publicKey: keypair.publicKey,
    });
    const taskId = ScheduledTaskId.make("task-mcp-drop-sig");
    const prompt = "Review staging metrics";
    const statement = {
      version: 1 as const,
      signers: [Signer.make("github:mreed-acme")],
      to: { environmentId: environment.environmentId, threadId: ThreadId.make(taskId) },
      id: MessageId.make(taskId),
      date: IsoDateTime.make("2026-01-05T12:00:00.000Z"),
      kind: "schedule" as const,
      files: [] as const,
    };
    const armored = (yield* Effect.promise(() =>
      signBytesWithOpenPgp(buildSignedBytes(statement, prompt), keypair.privateKey, statement.date),
    )).trim();
    const created = (yield* schedules.upsert({
      id: taskId,
      title: "Metrics check",
      prompt,
      projectId: ProjectId.make("project"),
      schedule: { type: "interval", everyMs: 60_000 },
      enabled: true,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
      signature: { statement, armored },
    })).task;
    expect(created.signature?.verdict.is).toBe("valid");

    const updated = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: taskId, prompt: "Updated by agent" }),
      ),
      Effect.provide(Mcp.layer),
    );
    expect(updated.scheduledTaskId).toBe(taskId);
    expect((yield* schedules.list()).tasks.find((t) => t.id === taskId)?.signature).toBeUndefined();
  }).pipe(Effect.provide(layerCore)),
);
