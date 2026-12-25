// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- a fake gateway for the server to call
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeZlib from "node:zlib";

export type Step =
  | { readonly do: "delegate"; readonly role: string }
  | { readonly do: "work"; readonly seconds?: number }
  | { readonly do: "say"; readonly text: string; readonly thenClose?: boolean };

export interface GatewayCall {
  readonly at: number;
  readonly role: string;
  readonly path: string;
  readonly model: string;
  readonly status: number;
  readonly isWhileClosed: boolean;
  readonly answered: string;
}

export const CAUSES = ["budget", "login", "listedLogin", "providerLimit", "error"] as const;
export type ClosedBy = (typeof CAUSES)[number];

type Json = Record<string, unknown>;

const LEAST_RETRY_AFTER_SECONDS = 61;
const KEY_NAME = "swarm";
const DELEGATE_TOOL = "mcp__t3-code__delegate_task";

export const roleMark = (role: string) => `[[role:${role}]]`;

const roleIn = (texts: ReadonlyArray<string>) =>
  texts.map((text) => /\[\[role:(\w+)\]\]/u.exec(text)?.[1]).find((role) => role !== undefined);

const asList = (value: unknown): ReadonlyArray<Json> =>
  Array.isArray(value) ? (value as ReadonlyArray<Json>) : [];

const textsOf = (content: unknown): ReadonlyArray<string> =>
  typeof content === "string"
    ? [content]
    : asList(content).flatMap(({ text, content: inner }) =>
        typeof text === "string" ? [text] : textsOf(inner),
      );

const spelled = (seconds: number) =>
  [
    [Math.floor(seconds / 3600), "h"],
    [Math.floor((seconds % 3600) / 60), "m"],
    [seconds % 60, "s"],
  ]
    .filter(([count], index) => count !== 0 || index === 2)
    .map(([count, unit]) => `${count}${unit}`)
    .join("");

export class FakeBudgetGateway {
  readonly calls: Array<GatewayCall> = [];
  readonly heard = new Map<string, Set<string>>();
  readonly tools = new Map<string, ReadonlyArray<string>>();
  readonly #steps = new Map<string, Array<Step>>();
  readonly #released = new Set<string>();
  readonly #searched = new Set<string>();
  readonly #refusals = new Map<
    string,
    { readonly at: number; readonly retryAt: number; readonly reason: string }
  >();
  readonly #server = NodeHttp.createServer(
    (request, response) => void this.#answer(request, response),
  );
  readonly #heldAnswers = new Map<string, PromiseWithResolvers<void>>();
  readonly #refusedRoles = new Map<string, ClosedBy>();
  #opensAt = 0;
  #forecastMs = 0;
  #isClosed = false;
  #closedBy: ClosedBy = "budget";
  #isBudgetEmpty = false;
  #nextId = 1;
  closeAfterSay: () => void = () => {};
  bodiesFile: string | undefined;

  async listen() {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.#server.address() as NodeNet.AddressInfo).port}`;
  }

  stop() {
    this.#server.closeAllConnections();
    this.#server.close();
  }

  play(role: string, steps: ReadonlyArray<Step>) {
    this.#steps.set(role, [...steps]);
  }

  release(role: string) {
    this.#released.add(role);
  }

  close(forecastMs: number, closedBy: ClosedBy = "budget") {
    this.#isClosed = true;
    this.#closedBy = closedBy;
    this.#isBudgetEmpty = true;
    this.#forecastMs = forecastMs;
    this.#opensAt = Date.now() + forecastMs;
  }

  open() {
    this.#isClosed = false;
    this.#isBudgetEmpty = false;
  }

  holdLastAnswer(role: string) {
    this.#heldAnswers.set(role, Promise.withResolvers());
  }

  sendLastAnswer(role: string) {
    this.#heldAnswers.get(role)?.resolve();
    this.#heldAnswers.delete(role);
  }

  refuse(roles: ReadonlyArray<string>, forecastMs: number, closedBy: ClosedBy) {
    this.#forecastMs = forecastMs;
    this.#opensAt = Date.now() + forecastMs;
    for (const role of roles) this.#refusedRoles.set(role, closedBy);
  }

  accept(role: string) {
    this.#refusedRoles.delete(role);
  }

  get opensAt() {
    return this.#opensAt;
  }

  openBudgetAlone() {
    this.#isBudgetEmpty = false;
  }

  get isClosed() {
    return this.#isClosed;
  }

  get roles() {
    return [...this.#steps.keys()];
  }

  left(role: string) {
    return this.#steps.get(role)?.length ?? 0;
  }

  callsOf(role: string) {
    return this.calls.filter((call) => call.role === role);
  }

  #retryAt() {
    const now = Date.now();
    if (this.#opensAt <= now) this.#opensAt = now + this.#forecastMs;
    return Math.max(this.#opensAt, now + LEAST_RETRY_AFTER_SECONDS * 1000);
  }

  #log(call: Omit<GatewayCall, "at" | "isWhileClosed">) {
    this.calls.push({ ...call, at: Date.now(), isWhileClosed: this.#isClosed });
  }

  #status() {
    const now = new Date().toISOString();
    return {
      version: 1,
      enabled: true,
      now,
      you: { key: KEY_NAME, role: "reader" },
      enforce: "on",
      limits: { on: true },
      providers: ["claude", "codex"].map((provider) => ({
        provider,
        enforcing: true,
        pace_usd_per_hour: 10,
        pot: {
          usd: this.#isBudgetEmpty ? 0 : 60,
          cap_usd: 120,
          opens_at: this.#isBudgetEmpty ? new Date(this.#opensAt).toISOString() : null,
        },
        spare: { open: false },
      })),
      keys: [
        {
          key: KEY_NAME,
          mode: "limited",
          mode_in_file: "limited",
          today: { calls: this.calls.length, usd: 1 },
          week: { calls: this.calls.length, usd: 1 },
          last_refused: [...this.#refusals].map(([model, { at, retryAt, reason }]) => ({
            provider: model.startsWith("claude") ? "claude" : "codex",
            model,
            reason,
            at: new Date(at).toISOString(),
            retry_at: new Date(retryAt).toISOString(),
          })),
        },
      ],
      events: [],
      next: "0",
    };
  }

  #refusal(path: string, model: string, closedBy: ClosedBy) {
    const retryAt = this.#retryAt();
    const seconds = Math.ceil((retryAt - Date.now()) / 1000);
    const opens = new Date(retryAt).toISOString();
    if (closedBy === "budget" || closedBy === "listedLogin")
      this.#refusals.set(model, {
        at: Date.now(),
        retryAt,
        reason: closedBy === "budget" ? "pace" : "empty",
      });
    const error =
      closedBy === "budget"
        ? {
            code: "gateway_key_budget",
            key: KEY_NAME,
            reason: "pace",
            retry_at: opens,
            message: `Gateway budget: key ${KEY_NAME} has used its pace. Opens ${opens.slice(11, 16)}Z. This is not your thread's own budget. (reset after ${spelled(seconds)})`,
          }
        : {
            message: `Gateway: every login has used up its limit: no auth available (model=${model}). Opens ${opens.slice(0, 16).replace("T", " ")}Z. (reset after ${spelled(seconds)})`,
          };
    return {
      seconds,
      body: path.endsWith("/messages")
        ? { type: "error", error: { type: "rate_limit_error", ...error } }
        : {
            error: {
              type: "usage_limit_reached",
              resets_at: Math.floor(retryAt / 1000),
              resets_in_seconds: seconds,
              ...error,
            },
          },
    };
  }

  #next(role: string): Step {
    const steps = this.#steps.get(role);
    const step = steps?.[0];
    if (step === undefined) return { do: "say", text: `${role} has nothing left to do.` };
    if (step.do !== "work") return steps!.shift()!;
    if (!this.#released.has(role)) return step;
    steps!.shift();
    return this.#next(role);
  }

  async #answer(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) {
    const path = (request.url ?? "").split("?")[0]!;
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(body));
    };
    if (request.method === "GET" || request.method === "HEAD") {
      if (path === "/v1/budgets") return json(200, this.#status());
      return json(path.endsWith("/models") ? 200 : 404, { data: [], models: [], object: "list" });
    }
    const chunks: Array<Buffer> = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const encoding = request.headers["content-encoding"];
    const plain =
      encoding === "zstd"
        ? NodeZlib.zstdDecompressSync(raw)
        : encoding === "gzip"
          ? NodeZlib.gunzipSync(raw)
          : raw;
    let body: Json;
    try {
      body = JSON.parse(plain.toString("utf8") || "{}") as Json;
    } catch {
      return json(400, { error: { message: "bad json" } });
    }
    if (path.endsWith("/count_tokens")) return json(200, { input_tokens: 1000 });
    const isClaude = path.endsWith("/messages");
    if (!isClaude && !path.endsWith("/responses")) return json(404, { error: { message: "no" } });

    const said = asList(isClaude ? body.messages : body.input)
      .filter(({ role }) => role === "user")
      .flatMap(({ content }) => textsOf(content));
    if (this.bodiesFile !== undefined)
      NodeFS.appendFileSync(this.bodiesFile, `${JSON.stringify({ path, body })}\n`);
    const role = roleIn(said) ?? "none";
    const model = String(body.model);
    if (role !== "none") {
      if (isClaude)
        this.tools.set(
          role,
          asList(body.tools).map(({ name }) => String(name)),
        );
    }
    const closedBy = this.#isClosed ? this.#closedBy : this.#refusedRoles.get(role);
    if (closedBy === "error") {
      this.#log({ role, path, model, status: 400, answered: "refused" });
      return json(400, {
        type: "error",
        error: { type: "invalid_request_error", message: "The request could not be processed." },
      });
    }
    if (closedBy === "providerLimit" && isClaude) {
      const reset = String(Math.floor(this.#retryAt() / 1000));
      this.#log({ role, path, model, status: 429, answered: "refused" });
      return json(
        429,
        { type: "error", error: { type: "rate_limit_error", message: "Usage limit reached." } },
        {
          "x-should-retry": "false",
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-reset": reset,
          "anthropic-ratelimit-unified-representative-claim": "five_hour",
          "anthropic-ratelimit-unified-5h-status": "rejected",
          "anthropic-ratelimit-unified-5h-reset": reset,
        },
      );
    }
    if (closedBy !== undefined) {
      const { seconds, body: refusal } = this.#refusal(path, model, closedBy);
      this.#log({ role, path, model, status: 429, answered: "refused" });
      return json(429, refusal, { "retry-after": String(seconds), "x-should-retry": "false" });
    }
    this.heard.set(role, new Set([...(this.heard.get(role) ?? []), ...said]));
    const names = isClaude ? asList(body.tools).map(({ name }) => String(name)) : [];
    if (
      this.#steps.get(role)?.[0]?.do === "delegate" &&
      names.includes("ToolSearch") &&
      !this.#searched.has(role)
    ) {
      this.#searched.add(role);
      this.#log({ role, path, model, status: 200, answered: "search" });
      return this.#sayClaude(response, body, { do: "search" });
    }
    const isAside = said.at(-1)?.startsWith("[SUGGESTION MODE") === true;
    const step: Step =
      role === "none" || isAside ? { do: "say", text: "Fake title" } : this.#next(role);
    this.#log({
      role,
      path,
      model,
      status: 200,
      answered: step.do === "say" ? `say: ${step.text}` : step.do,
    });
    if (step.do === "say" && !isAside) await this.#heldAnswers.get(role)?.promise;
    if (isClaude) this.#sayClaude(response, body, step);
    else this.#sayCodex(response, body, step);
    if (step.do === "say" && step.thenClose) this.closeAfterSay();
  }

  #sayClaude(
    response: NodeHttp.ServerResponse,
    body: Json,
    step: Step | { readonly do: "search" },
  ) {
    const call =
      step.do === "delegate"
        ? {
            name: DELEGATE_TOOL,
            input: {
              title: step.role,
              task: `${roleMark(step.role)} Do the work of ${step.role}.`,
            },
          }
        : step.do === "work"
          ? { name: "Bash", input: { command: `sleep ${step.seconds ?? 2}`, description: "Work" } }
          : step.do === "search"
            ? { name: "ToolSearch", input: { query: `select:${DELEGATE_TOOL}` } }
            : undefined;
    const id = this.#nextId++;
    const text = step.do === "say" ? step.text : "";
    const stop = call ? "tool_use" : "end_turn";
    const block = call
      ? { type: "tool_use", id: `toolu_fake${id}`, name: call.name, input: call.input }
      : { type: "text", text };
    const message = {
      id: `msg_fake${id}`,
      type: "message",
      role: "assistant",
      model: body.model,
      content: [block],
      stop_reason: stop,
      stop_sequence: null,
      usage: { input_tokens: 1000, output_tokens: 10 },
    };
    if (body.stream !== true) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(message));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, data: Json) =>
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send("message_start", { message: { ...message, content: [], stop_reason: null } });
    send("content_block_start", {
      index: 0,
      content_block: call ? { ...block, input: {} } : { type: "text", text: "" },
    });
    send("content_block_delta", {
      index: 0,
      delta: call
        ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) }
        : { type: "text_delta", text },
    });
    send("content_block_stop", { index: 0 });
    send("message_delta", {
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: 10 },
    });
    send("message_stop", {});
    response.end();
  }

  #sayCodex(response: NodeHttp.ServerResponse, _body: Json, step: Step) {
    const id = this.#nextId++;
    const item =
      step.do === "say"
        ? {
            type: "message",
            id: `msg_fake${id}`,
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: step.text, annotations: [] }],
          }
        : step.do === "work"
          ? {
              type: "custom_tool_call",
              id: `ctc_fake${id}`,
              call_id: `call_fake${id}`,
              status: "completed",
              name: "exec",
              namespace: "functions",
              input: `const r = await tools.exec_command({cmd: "sleep ${step.seconds ?? 2}"}); text(r.output);`,
            }
          : {
              type: "function_call",
              id: `fc_fake${id}`,
              call_id: `call_fake${id}`,
              status: "completed",
              name: "delegate_task",
              namespace: "mcp__t3_code_direct",
              arguments: JSON.stringify({
                title: step.role,
                task: `${roleMark(step.role)} Do the work of ${step.role}.`,
              }),
            };
    const made = { id: `resp_fake${id}` };
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (data: Json) =>
      response.write(`event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`);
    send({ type: "response.created", response: made });
    send({ type: "response.output_item.done", output_index: 0, item });
    send({
      type: "response.completed",
      response: {
        ...made,
        usage: {
          input_tokens: 1000,
          input_tokens_details: null,
          output_tokens: 10,
          output_tokens_details: null,
          total_tokens: 1010,
        },
      },
    });
    response.end();
  }
}
