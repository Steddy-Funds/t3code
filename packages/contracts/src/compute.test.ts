import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, ThreadId } from "./baseSchemas.ts";
import {
  ComputeAdapterId,
  ComputeGrantId,
  ComputeTargetId,
  computeReuseIsIncluded,
  type ComputeGrant,
  type ComputeSandboxTarget,
} from "./compute.ts";
import {
  ComputeDispatchInput,
  computeRawPermission,
  type ComputeProcessOperation,
} from "./computeOperation.ts";
import {
  COMPUTE_CHUNK_MAX_BASE64,
  COMPUTE_WORKER_VERSION,
  ComputeWorkerFrame,
  ComputePeerRequest,
  ComputeRawPeerRequest,
} from "./computeWorker.ts";

const resources = { cpuMillicores: 500, memoryBytes: 4096, diskBytes: 4096 };
const ref = { targetId: ComputeTargetId.make("target"), generation: 2 };
const environmentId = EnvironmentId.make("peer");
const worker: ComputeSandboxTarget = {
  ...ref,
  kind: "sandbox",
  adapterId: ComputeAdapterId.make("adapter"),
  environmentId,
  provider: "sbx",
  resourceId: "local",
  product: "local",
  name: "test",
  status: "running",
  channelReady: true,
  lastPingAtMs: 1000,
  expiresAtMs: 22000,
  sample: { sampledAtMs: 1000, receivedAtMs: 1000, total: resources, available: resources },
  cost: {
    kind: "included",
    policyRevision: 1,
    validUntilMs: 21000,
    maxTtlSeconds: 20,
    quota: resources,
  },
};

const grant: ComputeGrant = {
  grantId: ComputeGrantId.make("grant"),
  threadId: ThreadId.make("primary"),
  issuer: "admin",
  revision: 1,
  expiresAtMs: 5000,
  revokedAtMs: null,
  scope: {
    kind: "raw",
    target: { ...ref, kind: "raw", environmentId, linkId: "original", name: "peer" },
    operations: ["read", "write"],
    roots: ["/project"],
  },
};

describe("compute authority", () => {
  it("requires host-user execution rights for every path that starts a program", () => {
    const cwd = "/project";
    const commands: ComputeProcessOperation[] = [
      { kind: "exec", cwd, command: "pwd" },
      { kind: "git", cwd, args: ["status"] },
      { kind: "terminal", cwd, columns: 80, rows: 24 },
      { kind: "test", cwd, command: "test" },
      { kind: "service", cwd, command: "test", port: 8080 },
    ];
    for (const operation of commands) expect(computeRawPermission(operation)).toBe("exec");
    expect(computeRawPermission({ kind: "read", path: "a" })).toBe("read");
    expect(computeRawPermission({ kind: "patch", cwd, patch: "change" })).toBe("write");
    expect(computeRawPermission({ kind: "skill", name: "s", path: "script" })).toBeNull();
  });

  it("can reuse included capacity for a shared request or whole-target lease without paid rates", () => {
    const partial = { ...resources, cpuMillicores: 100 };
    expect(computeReuseIsIncluded(worker, partial, 10, 1000)).toBe(true);
    expect(computeReuseIsIncluded(worker, resources, 20, 1000)).toBe(true);
    expect(computeReuseIsIncluded({ ...worker, status: "stopped" }, resources, 10, 1000)).toBe(
      false,
    );
    expect(
      computeReuseIsIncluded({ ...worker, cost: { kind: "unknown" } }, resources, 10, 1000),
    ).toBe(false);
    expect(
      computeReuseIsIncluded(
        {
          ...worker,
          cost: {
            kind: "metered",
            rateRevision: 1,
            hourlyMicros: 100,
            validUntilMs: 21000,
          },
        },
        resources,
        10,
        1000,
      ),
    ).toBe(false);
    expect(computeReuseIsIncluded(worker, { ...resources, memoryBytes: 4097 }, 10, 1000)).toBe(
      false,
    );
    expect(computeReuseIsIncluded(worker, resources, 21, 1000)).toBe(false);
    expect(computeReuseIsIncluded(worker, resources, 20, 1001)).toBe(false);
    expect(computeReuseIsIncluded({ ...worker, expiresAtMs: 10999 }, resources, 10, 1000)).toBe(
      false,
    );
  });
});

const decodeFrame = Schema.decodeUnknownSync(ComputeWorkerFrame);
const decodePeer = Schema.decodeUnknownSync(ComputePeerRequest);
const decodeRawPeer = Schema.decodeUnknownSync(ComputeRawPeerRequest);
const decodeDispatch = Schema.decodeUnknownSync(ComputeDispatchInput);

describe("compute worker protocol", () => {
  const envelope = { version: COMPUTE_WORKER_VERSION, operationId: "call", target: ref };
  const peer = {
    version: COMPUTE_WORKER_VERSION,
    operationId: "call",
    namespace: "a".repeat(64),
    environmentId,
    adapterId: "adapter",
    runtimeMode: "full-access",
    interactionMode: "default",
  };

  it("has no implicit destination at revision zero", () => {
    const dispatch = {
      threadId: "primary",
      clientRequestId: "first",
      bindingRevision: 0,
      operation: { kind: "read", path: "a" },
    };
    expect(() => decodeDispatch(dispatch)).toThrow();
    expect(decodeDispatch({ ...dispatch, target: ref }).target).toEqual(ref);
  });

  it("keeps raw file grants separate from shells, job controls, workspace imports and adapter enrollment", () => {
    const context = {
      threadId: "primary",
      bindingRevision: 0,
      policyRevision: 1,
      workspaceId: "workspace",
      roots: ["/project"],
    };
    const raw = (command: unknown) => ({
      namespace: peer.namespace,
      grantId: grant.grantId,
      grantRevision: grant.revision,
      expiresAtMs: grant.expiresAtMs,
      scope: grant.scope,
      request: { ...envelope, context, command },
    });
    const read = raw({ kind: "dispatch", operation: { kind: "read", path: "/project/a" } });
    expect(decodeRawPeer(read)).toEqual(read);
    expect(() => decodePeer(read)).toThrow();
    expect(() =>
      decodeRawPeer({ ...read, request: { ...read.request, target: { ...ref, generation: 3 } } }),
    ).toThrow();
    expect(() => decodeRawPeer(raw({ kind: "cancel", jobId: "foreign" }))).toThrow();
    expect(() => decodeRawPeer(raw({ kind: "capture", revision: 1 }))).toThrow();
    const shell = raw({
      kind: "dispatch",
      operation: { kind: "git", cwd: "/project", args: ["status"] },
      jobId: "job",
      expiresAtMs: 3000,
      resources: null,
    });
    expect(() => decodeRawPeer(shell)).toThrow();
    const permitted = { ...shell, scope: { ...grant.scope, operations: ["exec"] } };
    expect(decodeRawPeer(permitted)).toEqual(permitted);
    expect(() => decodeRawPeer({ ...permitted, expiresAtMs: 2999 })).toThrow();

    // The right to fill a folder: `operations` only says what an older version takes it for.
    const start = { kind: "start", jobId: "job", expiresAtMs: 3000 };
    const deploys = (command: unknown, deploy: unknown, more = {}) => ({
      ...raw(command),
      scope: { ...grant.scope, operations: ["read"], deploy, ...more },
    });
    const check = { kind: "deliver", step: "check", folder: "/project" };
    const restart = { command: "make restart" };
    for (const allowed of [
      deploys(check, {}),
      deploys(start, restart),
      deploys({ kind: "cancel", jobId: "job" }, restart),
    ])
      expect(decodeRawPeer(allowed)).toEqual(allowed);
    for (const refused of [
      deploys(read.request.command, restart),
      deploys(shell.request.command, restart),
      deploys({ kind: "terminal", jobId: "job", input: "" }, restart),
      deploys(start, {}),
      deploys(start, { command: "make \u202erestart" }),
      deploys(start, { command: "make \u3164restart" }),
      deploys(check, {}, { operations: ["exec"] }),
      deploys(check, {}, { roots: ["/project", "/other"] }),
    ])
      expect(() => decodeRawPeer(refused)).toThrow();
  });

  it("caps a product name at the peer boundary as it does for a client", () => {
    const create = (product: string) => ({
      ...peer,
      command: {
        kind: "create",
        request: {
          operationId: peer.operationId,
          adapterId: peer.adapterId,
          product,
          resources,
          ttlSeconds: 10,
          maxCostMicros: 0,
          validUntilMs: 2000,
          policyRevision: 1,
        },
      },
    });
    expect(decodePeer(create("p".repeat(256))).command.kind).toBe("create");
    expect(() => decodePeer(create("p".repeat(257)))).toThrow();
  });

  it("requires a tracked job for every process and correlates the one-hop operation ID", () => {
    const request = {
      ...envelope,
      context: {
        threadId: "thread",
        bindingRevision: 1,
        policyRevision: 1,
        workspaceId: "workspace",
        roots: ["/work"],
      },
      command: {
        kind: "dispatch",
        operation: { kind: "exec", cwd: "/work", command: "pwd" },
        jobId: "job",
        expiresAtMs: 2000,
        resources,
      },
    };
    const payload = { ...peer, command: { kind: "worker", request } };
    expect(decodePeer(payload)).toEqual(payload);
    expect(() => decodePeer({ ...payload, operationId: "other" })).toThrow();
    expect(() =>
      decodePeer({
        ...peer,
        command: {
          kind: "worker",
          request: { ...request, command: { ...request.command, resources: null } },
        },
      }),
    ).toThrow();
    expect(() =>
      decodePeer({
        ...peer,
        command: {
          kind: "worker",
          request: { ...request, context: { ...request.context, bindingRevision: 0 } },
        },
      }),
    ).toThrow();
    expect(() =>
      decodeFrame({
        kind: "request",
        ...request,
        command: { kind: "dispatch", operation: request.command.operation },
      }),
    ).toThrow();
  });

  it("rejects oversized or malformed base64 relay frames", () => {
    const data = { ...envelope, kind: "data", sequence: 0 };
    const base64 = "A".repeat(COMPUTE_CHUNK_MAX_BASE64);
    expect(decodeFrame({ ...data, base64 }).kind).toBe("data");
    expect(() => decodeFrame({ ...data, base64: base64 + "AAAA" })).toThrow();
    expect(() => decodeFrame({ ...data, base64: "invalid!" })).toThrow();
  });

  it("rejects incompatible framing and prevents a linked adapter from accepting host or wake verbs", () => {
    expect(() => decodeFrame({ ...envelope, version: 0, kind: "ready" })).toThrow();
    expect(() =>
      decodeFrame({ ...envelope, kind: "result", result: { kind: "unrecognized" } }),
    ).toThrow();
    expect(decodePeer({ ...peer, command: { kind: "inventory" } }).command.kind).toBe("inventory");
    for (const kind of ["raw", "exec", "start", "wake", "resume"]) {
      expect(() => decodePeer({ ...peer, command: { kind } })).toThrow();
    }
  });
});
