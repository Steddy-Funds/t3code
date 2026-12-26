// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch -- serves CLIs from outside Effect
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeZlib from "node:zlib";

import { makeFakeChildKeyGateway } from "../../apps/server/testkit/FakeChildKeyGateway.ts";

export type Json = Record<string, unknown>;

export const RUN_IT = "[[run it]]";
export const CALL_IT = "[[call it]]";
const CODEX_DIRECT_TOOLS = ["delegate_task"];

interface T3ToolCall {
  readonly name: string;
  readonly input: Json;
}

interface Call {
  readonly path: string;
  readonly keys: ReadonlyArray<string>;
  readonly status: number;
}

const asList = (value: unknown) => (Array.isArray(value) ? (value as ReadonlyArray<Json>) : []);

const keysIn = (request: NodeHttp.IncomingMessage) =>
  [
    String(request.headers.authorization ?? "").replace("Bearer ", ""),
    String(request.headers["x-api-key"] ?? ""),
  ].filter(Boolean);

const isAppKey = (key: string | undefined) => key?.startsWith("sk-t3c-") === true;

export class Gateway {
  readonly agentKeys = new Set<string>();
  readonly appCalls: Array<{ readonly keys: ReadonlyArray<string>; readonly isKnown: boolean }> =
    [];
  readonly modelCalls: Array<Call> = [];
  readonly childKeys = makeFakeChildKeyGateway();
  readonly toolResults: Array<string> = [];
  childKeyReads = 0;
  command = "";
  toolCall: T3ToolCall | null = null;
  #nextId = 1;
  readonly #behind: string | null;
  readonly #server = NodeHttp.createServer((request, response) => {
    this.#answer(request, response).catch((error: unknown) => {
      response.writeHead(502, { "content-type": "text/plain" });
      response.end(String(error));
    });
  });

  constructor(agentsKey: string, behind: string | null) {
    this.#behind = behind;
    this.childKeys.parents.add(agentsKey);
    this.childKeys.takesChildKeys = false;
  }

  knows(key: string | undefined) {
    const hash = NodeCrypto.createHash("sha256")
      .update(key ?? "")
      .digest("hex");
    return this.childKeys.children().some(({ keySha256 }) => keySha256 === hash);
  }

  async listen() {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.#server.address() as NodeNet.AddressInfo).port}`;
  }

  stop() {
    this.#server.closeAllConnections();
    this.#server.close();
  }

  async #answer(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) {
    const path = (request.url ?? "").split("?")[0]!;
    const chunks: Array<Buffer> = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const keys = keysIn(request);
    if (this.#behind === null && this.#answersAlone(path, request, response, keys, raw)) return;
    if (!isAppKey(keys[0]) && !path.startsWith("/v1/budgets"))
      for (const key of keys) this.agentKeys.add(key);

    const isTurn =
      request.method === "POST" && (path.endsWith("/messages") || path.endsWith("/responses"));
    if (this.#behind !== null) {
      const passed = await this.#pass(this.#behind, request, raw);
      if (isTurn) this.modelCalls.push({ path, keys, status: passed.status });
      if (!isTurn || isAppKey(keys[0]) || passed.status !== 200) {
        response.writeHead(passed.status, passed.headers);
        response.end(passed.body);
        return;
      }
    }
    if (!isTurn) return this.#json(response, 200, { input_tokens: 1000 });
    const isZstd = request.headers["content-encoding"] === "zstd";
    const body = JSON.parse(String(isZstd ? NodeZlib.zstdDecompressSync(raw) : raw)) as Json;
    const isClaude = path.endsWith("/messages");
    const said = asList(isClaude ? body.messages : body.input);
    const answered = said.findLastIndex(
      ({ role, type }) => role === "assistant" || String(type).endsWith("_call"),
    );
    const latest = JSON.stringify(said.slice(answered + 1));
    if (/"(?:tool_result|[a-z_]+_call_output)"/u.test(latest)) this.toolResults.push(latest);
    if (isClaude) return this.#sayClaude(response, body, latest);
    this.#sayCodex(response, latest);
  }

  #json(response: NodeHttp.ServerResponse, status: number, body: unknown) {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  }

  #answersAlone(
    path: string,
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    keys: ReadonlyArray<string>,
    raw: Buffer,
  ) {
    if (path === "/v1/app-call") {
      this.appCalls.push({ keys, isKnown: this.knows(keys[0]) });
      this.#json(response, 200, {});
      return true;
    }
    if (path.startsWith("/v1/budgets/keys")) {
      const { status, body } = this.childKeys.answer(
        request.method ?? "GET",
        new URL(request.url ?? "", "http://127.0.0.1"),
        keys[0],
        raw.length === 0 ? null : String(raw),
        Date.now(),
      );
      if (request.method === "GET" && status === 200) this.childKeyReads++;
      this.#json(response, status, body);
      return true;
    }
    if (request.method === "POST") return false;
    for (const key of keys) this.agentKeys.add(key);
    this.#json(response, path.endsWith("/models") ? 200 : 404, { data: [] });
    return true;
  }

  async #pass(behind: string, request: NodeHttp.IncomingMessage, raw: Buffer) {
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers))
      if (
        typeof value === "string" &&
        !["host", "connection", "content-length", "accept-encoding", "expect"].includes(name)
      )
        headers.set(name, value);
    const answered = await fetch(`${behind}${request.url ?? ""}`, {
      method: request.method ?? "GET",
      headers,
      redirect: "manual",
      ...(raw.length > 0 && { body: new Uint8Array(raw) }),
    });
    const kept = ["content-type", "retry-after", "x-should-retry"].flatMap((name) => {
      const value = answered.headers.get(name);
      return value === null ? [] : [[name, value] as const];
    });
    return {
      status: answered.status,
      headers: Object.fromEntries(kept),
      body: Buffer.from(await answered.arrayBuffer()),
    };
  }

  #sayClaude(response: NodeHttp.ServerResponse, body: Json, latest: string) {
    const id = this.#nextId++;
    const mayRun = asList(body.tools).some(({ name }) => name === "Bash");
    const tool =
      mayRun && latest.includes(RUN_IT)
        ? { name: "Bash", input: { command: this.command, description: "Call the app" } }
        : mayRun && latest.includes(CALL_IT) && this.toolCall !== null
          ? { name: `mcp__t3-code__${this.toolCall.name}`, input: this.toolCall.input }
          : null;
    const block = tool
      ? { type: "tool_use", id: `toolu_fake${id}`, ...tool }
      : { type: "text", text: "Done" };
    const message = {
      id: `msg_fake${id}`,
      type: "message",
      role: "assistant",
      model: body.model,
      content: [block],
      stop_reason: tool ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1000, output_tokens: 10 },
    };
    if (body.stream !== true) return this.#json(response, 200, message);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, data: Json) =>
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send("message_start", { message: { ...message, content: [], stop_reason: null } });
    send("content_block_start", {
      index: 0,
      content_block: tool ? { ...block, input: {} } : { type: "text", text: "" },
    });
    send("content_block_delta", {
      index: 0,
      delta: tool
        ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) }
        : { type: "text_delta", text: "Done" },
    });
    send("content_block_stop", { index: 0 });
    send("message_delta", {
      delta: { stop_reason: message.stop_reason, stop_sequence: null },
      usage: { output_tokens: 10 },
    });
    send("message_stop", {});
    response.end();
  }

  #sayCodex(response: NodeHttp.ServerResponse, latest: string) {
    const id = this.#nextId++;
    const call = { call_id: `call_fake${id}`, status: "completed" };
    const inScript = (script: string) => ({
      ...call,
      type: "custom_tool_call",
      id: `ctc_fake${id}`,
      name: "exec",
      namespace: "functions",
      input: script,
    });
    const { toolCall } = this;
    const item = latest.includes(RUN_IT)
      ? inScript(
          `const r = await tools.exec_command({cmd: ${JSON.stringify(this.command)}, yield_time_ms: 30000}); text(r.output);`,
        )
      : latest.includes(CALL_IT) && toolCall !== null
        ? CODEX_DIRECT_TOOLS.includes(toolCall.name)
          ? {
              ...call,
              type: "function_call",
              id: `fc_fake${id}`,
              name: toolCall.name,
              namespace: "mcp__t3_code_direct",
              arguments: JSON.stringify(toolCall.input),
            }
          : inScript(
              `text(await tools.mcp__t3_code__${toolCall.name}(${JSON.stringify(toolCall.input)}));`,
            )
        : {
            type: "message",
            id: `msg_fake${id}`,
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "Done", annotations: [] }],
          };
    const usage = { input_tokens: 1000, output_tokens: 10, total_tokens: 1010 };
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (data: Json) =>
      response.write(`event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`);
    send({ type: "response.created", response: { id: `resp_fake${id}` } });
    send({ type: "response.output_item.done", output_index: 0, item });
    send({ type: "response.completed", response: { id: `resp_fake${id}`, usage } });
    response.end();
  }
}
