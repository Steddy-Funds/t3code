import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderSetupError,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  isProviderStartFault,
  knownProviderFailureMessage,
  makeProviderFailure,
  makeProviderFailureTurnItem,
  MAX_PROVIDER_FAILURE_MESSAGE_LENGTH,
  ContextHandoffBudgetError,
  ContextHandoffBackgroundWorkError,
} from "./failure.ts";
import * as IdAllocator from "./IdAllocator.ts";
import { gatewayOpensInMs, outageFixUrl, outageVendors, resetAfterMs } from "./outage.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

it("redacts credentials and URL secrets from provider failures", () => {
  const failure = makeProviderFailure({
    message:
      'request failed: Authorization: Bearer bearer-secret https://user:pass@example.test/path?access_token=url-secret#fragment {"token":"json-secret"} api_key=key-secret sk-abcdefghijklmnop',
    code: "provider_rejected",
    class: "provider_error",
  });

  assert.equal(failure.class, "provider_error");
  assert.equal(failure.code, "provider_rejected");
  assert.include(failure.message, "[REDACTED]");
  assert.include(failure.message, "https://example.test/path");
  assert.notInclude(failure.message, "bearer-secret");
  assert.notInclude(failure.message, "user:pass");
  assert.notInclude(failure.message, "url-secret");
  assert.notInclude(failure.message, "json-secret");
  assert.notInclude(failure.message, "key-secret");
  assert.notInclude(failure.message, "sk-abcdefghijklmnop");
});

it("asks for a sign-in only when the text says that a login or key was refused", () => {
  const gateway = (words: string) => `Gateway: every Codex login ${words}`;
  const refused = "no auth available (providers=codex, model=gpt-5)";
  const cases: ReadonlyArray<
    readonly [text: string, outage: string | undefined, failureClass?: "usage_limit"]
  > = [
    [`auth_unavailable: ${refused}`, "no_usable_login"],
    [
      '{"error":{"code":"auth_unavailable","message":"The request was refused."}}',
      "no_usable_login",
    ],
    [
      gateway(`has used up its limit: ${refused}. Opens 2026-01-02 03:04Z. (reset after 9h5m0s)`),
      undefined,
      "usage_limit",
    ],
    [gateway("is switched off in the gateway's dashboard. Sign in again there."), "switched_off"],
    [gateway(`is resting: ${refused}`), "no_usable_login"],
    ["Gateway: this key has been removed. Sign in again.", undefined],
    [
      "Gateway budget: key build has used its pace. (reset after 30m0s)",
      "key_budget",
      "usage_limit",
    ],
  ];
  const wrappers = [
    (text: string) => ({ message: `503 ${text}` }),
    (text: string) => ({
      message: `unexpected status 503 Service Unavailable: ${text}, url: https://gateway.example/v1/responses`,
    }),
    (text: string) => ({
      message: "Claude API error.",
      providerText: `API Error: 503 ${text}`,
      code: "authentication_failed",
      outage: "sign_in" as const,
    }),
  ];
  for (const [text, outage, failureClass = "provider_error"] of cases) {
    for (const wrap of wrappers) {
      const input = wrap(text);
      const failure = makeProviderFailure({ ...input, class: "provider_error" });
      assert.equal(failure.outage, outage, input.message);
      assert.equal(failure.class, failureClass, input.message);
      if (text.startsWith("Gateway")) assert.equal(failure.message, text);
    }
  }
  const signIn = gateway(`needs a new sign-in: ${refused}`);
  assert.include(makeProviderFailure({ message: `429 ${signIn}` }), {
    outage: "sign_in",
    message: signIn,
  });
});

it("reads a gateway's text behind its error code, and not where another text quotes it", () => {
  const refused = "no auth available (providers=codex, model=gpt-5)";
  const texts = [
    [
      `Gateway: every Codex login has used up its limit: ${refused}. Opens 2030-01-01 01:47Z. (reset after 43h50m0s)`,
      { class: "usage_limit", outage: undefined },
      { vendors: ["codex"], opensInMs: 157_800_000 },
    ],
    [
      `Gateway: every Codex login needs a new sign-in: ${refused}`,
      { class: "provider_error", outage: "sign_in" },
      { vendors: ["codex"], opensInMs: undefined },
    ],
    [
      "Gateway: every Codex login is switched off in the gateway's dashboard.",
      { class: "provider_error", outage: "switched_off" },
      { vendors: ["Codex"], opensInMs: undefined },
    ],
    [
      "Gateway budget: key build has used its pace. Opens 15:39Z. (reset after 30m0s)",
      { class: "usage_limit", outage: "key_budget" },
      { vendors: [], opensInMs: 1_800_000 },
    ],
  ] as const;
  const printed = (text: string) => [
    text,
    `unexpected status 503 Service Unavailable: ${text}`,
    `unexpected status 503 Service Unavailable: ${text}, url: https://gateway.example/v1/responses`,
    `API Error: 503 ${text}`,
    `API Error: Request rejected (429) · ${text}`,
    `API Error: 503 ${text.replace(/\.$/u, "")}. This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (gateway.example).`,
    `Failed to authenticate. API Error: 403 ${text}`,
    `API Error: 503 {"error":{"type":"server_error","message":"${text}"}}`,
  ];
  for (const [text, { outage, ...expected }, { vendors, opensInMs }] of texts) {
    for (const coded of [text, `auth_unavailable: ${text}`]) {
      for (const message of printed(coded)) {
        const failure = makeProviderFailure({ message, class: "provider_error" });
        assert.include(failure, { ...expected, message: text }, message);
        assert.equal(failure.outage, outage, message);
        assert.deepEqual(outageVendors(message), vendors, message);
        assert.equal(gatewayOpensInMs(message), opensInMs, message);
      }
    }
    for (const quoted of [`The tool printed: ${text}`, `one_code: other_code: ${text}`]) {
      const message = `API Error: 400 ${quoted}`;
      const failure = makeProviderFailure({ message, class: "provider_error" });
      assert.include(failure, { class: "provider_error", message }, message);
      assert.notInclude(["key_budget", "switched_off"], failure.outage, message);
      assert.isUndefined(gatewayOpensInMs(message), message);
    }
  }
});

it("says when a login or a bill is why a model can't run, and never for a passing failure", () => {
  const cases: ReadonlyArray<
    readonly [
      expected: string | undefined,
      message: string,
      known?: { readonly code?: string; readonly httpStatus?: number },
    ]
  > = [
    [
      "no_usable_login",
      "503 auth_unavailable: no auth available (providers=codex, model=gpt-5)",
      { code: "401", httpStatus: 401 },
    ],
    [
      "no_usable_login",
      "unexpected status 503 Service Unavailable: auth_unavailable: no auth available (providers=codex, model=gpt-5), url: https://gateway.example/v1/responses",
    ],
    ["sign_in", "unexpected status 401 Unauthorized: Missing bearer token"],
    ["sign_in", "Failed to authenticate. API Error: 401 OAuth token has expired."],
    ["sign_in", "Invalid API key · Please run /login"],
    ["sign_in", "The request was refused.", { code: "unauthorized" }],
    ["sign_in", "The request was refused.", { httpStatus: 401 }],
    [
      "billing",
      "API error 402 [claude/claude-opus]: Billing verification failed. Please go here: https://gateway.example/billing (billing_error)",
    ],
    ["billing", 'API Error: 402 {"error":{"type":"billing_error","message":"Pay the invoice."}}'],
    ["billing", "Your credit balance is too low to access the API."],
    ["billing", "The request was refused.", { code: "insufficient_quota" }],
    [
      "key_budget",
      "API Error: Request rejected (429) · Gateway budget: key build has used its pace. Opens 15:39Z. (reset after 30m0s)",
    ],
    [
      "switched_off",
      "Failed to authenticate. API Error: 403 Gateway: every claude login is switched off in the gateway's dashboard.",
      { code: "authentication_failed" },
    ],
    [
      "switched_off",
      "unexpected status 400 Bad Request: Gateway: every codex login is switched off in the gateway's dashboard.",
    ],
    [undefined, "401 Gateway: this key has been removed. Sign in again.", { code: "401" }],
    [undefined, "429 All credentials for model gpt-5 are cooling down (reset after 5m0s)"],
    [undefined, "503 Service Unavailable"],
    [undefined, "unexpected status 503 Service Unavailable: upstream connect error"],
    [undefined, "API Error: 529 overloaded_error"],
    [undefined, "API Error: 403 Your account does not have access to this model."],
    [undefined, "API Error: Request rejected (429) · This request would exceed your rate limit."],
    [
      undefined,
      "You exceeded your current quota, please check your plan and billing details.",
      { httpStatus: 429 },
    ],
    [undefined, "The request timed out."],
    [undefined, "The model discussed a billing page and how to sign in."],
  ];
  for (const [expected, message, known] of cases) {
    assert.equal(makeProviderFailure({ message, ...known }).outage, expected, message);
  }
  assert.equal(
    makeProviderFailure({ cause: { _tag: "AcpRequestError", code: -32000 } }).outage,
    "sign_in",
  );
});

it("shows a gateway's own words in place of T3's", () => {
  const failure = makeProviderFailure({
    message: "Claude API rate limit reached. Try again later.",
    providerText:
      "API Error: Request rejected (429) · Gateway budget: key build has used its pace. Opens 15:39Z. (reset after 30m0s)",
    class: "usage_limit",
  });
  assert.equal(
    failure.message,
    "Gateway budget: key build has used its pace. Opens 15:39Z. (reset after 30m0s)",
  );
});

it("reads the vendors, the page that fixes it and the wait from the provider's words", () => {
  for (const [text, vendors] of [
    ["no auth available (providers=codex, model=gpt-5)", ["codex"]],
    ["no auth available (providers=codex,claude,codex, model=x)", ["claude", "codex"]],
    ["no auth available (providers=codex, claude)", ["claude", "codex"]],
    ["Gateway: every Codex and Claude login is switched off", ["Claude", "Codex"]],
    ["Gateway: every Codex login needs a new sign-in: (providers=codex, model=x)", ["codex"]],
    ["503 Service Unavailable", []],
  ] as const) {
    assert.deepEqual(outageVendors(text), vendors, text);
  }
  assert.equal(
    outageFixUrl("Please go here: https://gateway.example/billing (billing_error)"),
    "https://gateway.example/billing",
  );
  assert.equal(
    outageFixUrl("Pay at HTTPS://gateway.example/Bill."),
    "https://gateway.example/Bill",
  );
  assert.equal(outageFixUrl("Pay at http://gateway.example/billing"), undefined);
  assert.equal(
    resetAfterMs("Gateway budget: key a (reset after 9h) has used its pace. (reset after 30m0s)"),
    1_800_000,
  );
});

it("redacts credentials whose key names end in a credential word", () => {
  const failure = makeProviderFailure({
    code: '{"refresh_token":"code value"}',
    message:
      'oauth refresh failed: client_secret=client-value refresh_token=refresh-value {"client_secret":"json-value"} clientSecret: camel-value X-Auth-Token: header-value max_tokens=4096',
  });

  assert.equal(failure.code, '{"refresh_token":"[REDACTED]"}');
  assert.equal(
    failure.message,
    'oauth refresh failed: client_secret=[REDACTED] refresh_token=[REDACTED] {"client_secret":"[REDACTED]"} clientSecret: [REDACTED] X-Auth-Token: [REDACTED] max_tokens=4096',
  );
});

it("reports an oversized provider request as not retryable instead of the gateway's error page", () => {
  for (const message of [
    "413 <html>\n<head><title>413 Request Entity Too Large</title></head>\n<body>\n<center><h1>413 Request Entity Too Large</h1></center>\n<hr><center>nginx</center>\n</body>\n</html>",
    "unexpected status 413 Payload Too Large: request body exceeds the limit",
    'API Error: 413 {"type":"error","error":{"type":"request_too_large"}}',
  ]) {
    const failure = makeProviderFailure({ message, class: "provider_error", retryable: true });

    assert.equal(failure.class, "provider_error");
    assert.equal(failure.retryable, false);
    assert.equal(
      failure.message,
      "This thread's request is too large for the provider (HTTP 413), so retrying fails the same way. Start a fresh session with /clear, or continue in a new thread.",
    );
  }
  for (const message of [
    "Request too large for gpt-4o on tokens per min (TPM): Limit 30000, Requested 41300.",
    "Rate limited after 413 requests.",
    "Tool result content too large to return.",
  ]) {
    const failure = makeProviderFailure({ message, retryable: true });
    assert.equal(failure.message, message);
    assert.equal(failure.retryable, true);
  }
});

it("does not expose arbitrary cause messages and preserves explicit messages", () => {
  const cause = new Error("Adapter failed", {
    cause: new Error("Session expired. Sign in again."),
  });
  for (const value of [
    cause,
    Cause.fail(cause),
    "Session expired. Sign in again.",
    { message: "Session expired. Sign in again." },
  ]) {
    assert.equal(makeProviderFailure({ cause: value }).message, "Provider turn failed.");
    assert.equal(
      makeProviderFailure({ cause: value, message: "Provider connection closed." }).message,
      "Provider connection closed.",
    );
  }
});

it("preserves actionable T3 errors wrapped by turn startup", () => {
  for (const error of [
    new ContextHandoffBudgetError(),
    new ContextHandoffBackgroundWorkError(),
    new ProviderSetupError({
      instanceId: ProviderInstanceId.make("codex"),
      operation: "runtime",
      detail: "Codex 0.144.3 does not work with this T3 Code release.",
    }),
  ]) {
    const cause = new ProviderAdapter.ProviderAdapterTurnStartError({
      driver: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread:handoff-error"),
      providerThreadId: ProviderThreadId.make("provider-thread:handoff-error"),
      runId: RunId.make("run:handoff-error"),
      cause: error,
    });
    assert.equal(makeProviderFailure({ cause: Cause.fail(cause) }).message, error.message);
  }
  const unanswered = {
    _tag: "CodexAppServerUnresponsiveError",
    message: "Codex app-server did not answer turn/start within 2 minutes.",
  };
  assert.equal(
    makeProviderFailure({
      cause: Cause.fail({ _tag: "ProviderAdapterEventStreamError", cause: unanswered }),
    }).message,
    unanswered.message,
  );
});

it("tells the user to sign in only when an ACP agent answers auth_required", () => {
  const providerSessionId = ProviderSessionId.make("provider-session:private-id");
  const sessionOpenFailure = (code: number) => ({
    _tag: "ProviderSessionOpenError",
    cause: new ProviderAdapter.ProviderAdapterOpenSessionError({
      driver: ProviderDriverKind.make("acpRegistry"),
      providerSessionId,
      cause: Cause.fail({ _tag: "AcpRequestError", code, errorMessage: "Private agent text" }),
    }),
  });

  assert.equal(
    makeProviderFailure({ cause: Cause.fail(sessionOpenFailure(-32000)) }).message,
    "The provider needs you to sign in. Sign in from its provider settings or with its own CLI or app, then retry the turn.",
  );
  assert.isUndefined(knownProviderFailureMessage(sessionOpenFailure(-32603)));
});

it("says why a session never opened, and whether the provider is at fault", () => {
  const driver = ProviderDriverKind.make("antigravity");
  const providerSessionId = ProviderSessionId.make("provider-session:unopened");
  const opening = (cause: unknown, signIn?: true) => ({
    _tag: "ProviderSessionOpenError",
    cause: new ProviderAdapter.ProviderAdapterOpenSessionError({
      driver,
      providerSessionId,
      cause,
      ...(signIn && { requiresSignIn: signIn }),
    }),
  });
  const acp = (tag: string, fields: object) => ({ _tag: `Acp${tag}Error`, ...fields });
  const noBrowser = acp("Request", { code: -32603, errorMessage: "Private agent text" });
  const signIn = makeProviderFailure({ cause: opening(noBrowser, true) });
  assert.include(signIn.message, "needs you to sign in");
  assert.equal(signIn.outage, "sign_in");
  assert.equal(
    makeProviderFailure({
      cause: opening(noBrowser, true),
      message: knownProviderFailureMessage(opening(noBrowser, true)),
    }).outage,
    "sign_in",
  );
  for (const [cause, reason, isProvider] of [
    [
      acp("Transport", { detail: "session/new timed out waiting for RPC response" }),
      "session/new timed out waiting for RPC response",
      true,
    ],
    [acp("Spawn", { cause: { _tag: "PlatformError" } }), "its program could not be started", true],
    [
      acp("Request", { code: -32603, method: "session/new", errorMessage: "Private agent text" }),
      "its agent answered `session/new` with error -32603",
      true,
    ],
    [
      acp("Request", { code: -32602, method: "session/new", errorMessage: "Private agent text" }),
      "its agent answered `session/new` with error -32602",
      false,
    ],
    [acp("Spawn", { cause: { code: "ENOMEM" } }), "its program could not be started", false],
  ] as const) {
    assert.equal(
      knownProviderFailureMessage(opening(cause)),
      `The provider session could not be opened: ${reason}. Check that the provider is installed and signed in, then retry the turn.`,
    );
    assert.equal(isProviderStartFault(opening(cause)), isProvider, reason);
  }
  const setup = (detail: string) =>
    opening(
      new ProviderSetupError({
        instanceId: ProviderInstanceId.make("antigravity"),
        operation: "configure",
        detail,
      }),
    );
  const loginOut = "Gateway: every antigravity login needs a new sign-in: no auth available";
  assert.deepInclude(makeProviderFailure({ cause: setup(loginOut) }), {
    message: loginOut,
    outage: "sign_in",
  });
  assert.isUndefined(makeProviderFailure({ cause: setup("Sign in again.") }).outage);
  const sandboxRefusal = opening("This sandbox can’t use that sign-in.", true);
  assert.isUndefined(makeProviderFailure({ cause: sandboxRefusal }).outage);
  for (const [cause, isProvider] of [
    [sandboxRefusal, false],
    [Cause.interrupt(), false],
    [opening(acp("ProcessExited", { signal: "SIGKILL" })), false],
    [opening(acp("ProcessExited", { code: 1, stderr: "JavaScript heap out of memory" })), false],
    [opening(acp("ProcessExited", { code: 1 })), true],
    [{ _tag: "ProviderWorkspaceMissingError" }, false],
    [opening({ _tag: "ProviderSetupError", operation: "start" }), false],
    [opening({ _tag: "ProviderSetupError", operation: "runtime" }), true],
    [
      opening({
        _tag: "ProviderSetupError",
        operation: "configure",
        detail: "Gateway: every antigravity login needs a new sign-in: no auth available",
      }),
      true,
    ],
    [
      opening({
        _tag: "ProviderSetupError",
        operation: "configure",
        detail: "The gateway at https://gateway.test refused the key (HTTP 401).",
      }),
      false,
    ],
  ] as const)
    assert.equal(isProviderStartFault(cause), isProvider);
});

it("surfaces Codex managed requirements rejections for simple and compound policy variants", () => {
  const codexRejection = (message: string) =>
    new ProviderAdapter.ProviderAdapterTurnStartError({
      driver: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread:codex-requirements"),
      providerThreadId: ProviderThreadId.make("provider-thread:codex-requirements"),
      runId: RunId.make("run:codex-requirements"),
      cause: {
        _tag: "CodexAppServerRequestError",
        method: "turn/start",
        message,
      },
    });

  assert.equal(
    makeProviderFailure({
      cause: Cause.fail(
        codexRejection(
          "invalid thread settings override: invalid value for `approval_policy`: `Never` is not in the allowed set [OnRequest, UnlessTrusted]",
        ),
      ),
    }).message,
    "Codex's managed requirements do not allow `approval_policy` `Never`, which this thread's access mode uses. Switch the thread to an access mode the policy allows.",
  );

  assert.equal(
    makeProviderFailure({
      cause: Cause.fail(
        codexRejection(
          "invalid thread settings override: invalid value for `approval_policy`: `Granular(GranularApprovalConfig { sandbox_approval: false, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: true })` is not in the allowed set [Never, OnRequest, UnlessTrusted]",
        ),
      ),
    }).message,
    "Codex's managed requirements do not allow `approval_policy` `Granular`, which this thread's access mode uses. Switch the thread to an access mode the policy allows.",
  );

  const sandboxFailure = makeProviderFailure({
    cause: Cause.fail(
      codexRejection(
        'invalid thread settings override: invalid value for `sandbox_mode`: `WorkspaceWrite { writable_roots: ["/private/secret"] }` is not in the allowed set [ReadOnly]',
      ),
    ),
  });
  assert.equal(
    sandboxFailure.message,
    "Codex's managed requirements do not allow `sandbox_mode` `WorkspaceWrite`, which this thread's access mode uses. Switch the thread to an access mode the policy allows.",
  );
  assert.notInclude(sandboxFailure.message, "/private/secret");

  // Codex 0.177's permission-profile requirements reject Full access with this wording.
  const profileFailure = makeProviderFailure({
    cause: Cause.fail(codexRejection("managed requirements do not allow `:danger-full-access`")),
  });
  assert.include(profileFailure.message, "managed requirements");
  assert.include(profileFailure.message, "Switch the thread to an access mode the policy allows.");

  assert.isUndefined(
    knownProviderFailureMessage(codexRejection("unrelated internal codex error with secret=xyz")),
  );
});

it("does not expose defect text nested inside a known error category", () => {
  const failure = makeProviderFailure({
    cause: {
      _tag: "ProviderAdapterEventStreamError",
      cause: new Error(
        `Session rejected: Bearer nested-secret https://user:pass@example.test/path?token=secret ${"x".repeat(5000)}`,
      ),
    },
  });
  assert.include(failure.message, "provider event stream closed unexpectedly");
  assert.notInclude(failure.message, "Session rejected:");
  assert.notInclude(failure.message, "nested-secret");
  assert.notInclude(failure.message, "user:pass");
  assert.notInclude(failure.message, "token=secret");
  assert.isBelow(failure.message.length, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH);
});

it("truncates long provider failure messages at whole grapheme clusters", () => {
  const limit = MAX_PROVIDER_FAILURE_MESSAGE_LENGTH - 1;
  for (const cluster of ["\u{1F1E9}\u{1F1EA}", "\u{1F469}\u200D\u{1F4BB}", "e\u0301"]) {
    const kept = "x".repeat(limit - cluster.length + 1);
    const failure = makeProviderFailure({ message: `${kept}${cluster} tail` });
    assert.equal(failure.message, `${kept}…`);
  }
});

it("keeps only trusted Google account verification URLs on provider failures", () => {
  const validUrls = [
    "https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn",
    "https://accounts.google.com/signin/continue?sarp=1&scc=1&plt=fixture",
  ];
  for (const url of validUrls) {
    assert.equal(makeProviderFailure({ verificationUrl: url }).verificationUrl, url);
  }
  for (const invalid of [
    undefined,
    "",
    "http://accounts.google.com/v3/signin/continue?plt=fixture",
    "https://accounts.google.com/v3/signin/continue?",
    "https://accounts.google.com/logout?continue=https://example.invalid",
    "https://accounts.google.com.example.invalid/v3/signin/continue?plt=fixture",
    "https://accounts.google.com/v3/signin/continue?plt=fixture#frag",
    "https://accounts.google.com/v3/signin/continue?plt=fixture\u0007",
  ]) {
    assert.isUndefined(makeProviderFailure({ verificationUrl: invalid }).verificationUrl);
  }
});

it.effect("keys terminal failure items by provider turn across retries and fallback paths", () =>
  Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const driver = ProviderDriverKind.make("codex");
    const runId = RunId.make("run:provider-failure-id");
    const base = {
      idAllocator,
      driver,
      threadId: ThreadId.make("thread:provider-failure-id"),
      runId,
      nodeId: NodeId.make("node:provider-failure-id"),
      providerThreadId: ProviderThreadId.make("provider-thread:provider-failure-id"),
      itemOrdinal: 101,
      failure: makeProviderFailure({ message: "Provider failed" }),
      occurredAt: DateTime.makeUnsafe("2026-06-22T12:00:00.000Z"),
    } as const;
    const firstTurnId = ProviderTurnId.make("provider-turn:provider-failure-id:first");
    const secondTurnId = ProviderTurnId.make("provider-turn:provider-failure-id:second");

    const firstAttempt = makeProviderFailureTurnItem({
      ...base,
      providerTurnId: firstTurnId,
    });
    const retriedAttempt = makeProviderFailureTurnItem({
      ...base,
      providerTurnId: secondTurnId,
    });
    const ingestorFallback = makeProviderFailureTurnItem({
      ...base,
      runId: null,
      nodeId: null,
      providerTurnId: firstTurnId,
    });

    assert.notEqual(firstAttempt.id, retriedAttempt.id);
    assert.equal(firstAttempt.id, ingestorFallback.id);
    assert.equal(firstAttempt.ordinal, 101);
  }).pipe(Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)))),
);
