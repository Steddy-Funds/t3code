#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-fetch -- a child process that speaks ACP over stdio, with no Effect runtime of its own
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

interface Message {
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

interface Step {
  readonly tool?: string;
  readonly arguments?: unknown;
  readonly as?: string;
  readonly waitFor?: string;
}

const STEPS = ["gate: ", "  > gate once reminded: "];

const [, , promptLog, answerLog, summaries] = process.argv;
const { T3_ACP_MCP_ENDPOINT: endpoint, T3_ACP_MCP_AUTHORIZATION: authorization } = process.env;
if (promptLog === undefined || answerLog === undefined || summaries === undefined) {
  throw new Error("usage: gate-agent.ts <prompt log> <answer log> <summaries>");
}

const send = (message: Record<string, unknown>) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const answerOf = (body: string) => {
  const events = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length));
  return JSON.parse(events.at(-1) ?? body) as {
    readonly result?: { readonly structuredContent?: unknown; readonly content?: unknown };
    readonly error?: unknown;
  };
};

const connect = async () => {
  if (endpoint === undefined || authorization === undefined) {
    throw new Error("T3 gave this agent none of its tools");
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization,
  };
  const post = async (message: Record<string, unknown>) => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    });
    const session = response.headers.get("mcp-session-id");
    if (session !== null) headers["mcp-session-id"] = session;
    return response.text();
  };
  await post({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "mailbox-gate", version: "1" },
    },
  });
  await post({ method: "notifications/initialized" });
  return async (step: Step) => {
    const { result, error } = answerOf(
      await post({
        id: 2,
        method: "tools/call",
        params: { name: step.tool, arguments: step.arguments ?? {} },
      }),
    );
    return error ?? result?.structuredContent ?? result?.content;
  };
};

const cancelled = new Set<string>();

const waitFor = async (sessionId: string, path: string) => {
  while (!NodeFS.existsSync(path) && !cancelled.has(sessionId)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

const summaryAskedIn = (prompt: string) =>
  NodeFS.readFileSync(summaries, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { readonly of: string; readonly summary: unknown })
    .find(({ of }) => prompt.includes(`>${of}</mail_title_`))?.summary;

const runPrompt = async (sessionId: string, params: Record<string, unknown>) => {
  const blocks = params.prompt as ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  const prompt = blocks.map((block) => block.text ?? `[${block.type}]`).join("\n");
  cancelled.delete(sessionId);
  NodeFS.appendFileSync(promptLog, `${JSON.stringify({ sessionId, prompt })}\n`);
  const says = (text: string) =>
    send({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      },
    });
  const steps = prompt.split("\n").flatMap((line) => {
    const mark = STEPS.find((each) => line.startsWith(each));
    return mark === undefined ? [] : (JSON.parse(line.slice(mark.length)) as ReadonlyArray<Step>);
  });
  for (const step of steps) {
    if (step.waitFor !== undefined) {
      says("waiting\n");
      await waitFor(sessionId, step.waitFor);
      continue;
    }
    const call = await connect();
    const answer = await call(step);
    NodeFS.appendFileSync(answerLog, `${JSON.stringify({ as: step.as ?? step.tool, answer })}\n`);
    says(`Called ${step.tool}.\n`);
  }
  if (steps.length === 0) {
    const summary = summaryAskedIn(prompt);
    says(summary === undefined ? "Read." : JSON.stringify(summary));
  }
  return { stopReason: cancelled.has(sessionId) ? "cancelled" : "end_turn" };
};

const models = {
  currentModelId: "gate",
  availableModels: [{ modelId: "gate", name: "Gate" }],
};

const handle = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        authMethods: [],
        agentInfo: { name: "mailbox-gate", version: "1" },
      };
    case "session/new":
      return { sessionId: NodeCrypto.randomUUID(), models };
    case "session/load":
      return { models };
    case "session/prompt":
      return runPrompt(String(params.sessionId), params);
    case "authenticate":
    case "session/set_mode":
    case "session/set_model":
      return {};
    default:
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
};

NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  .on("line", (line) => {
    if (line.trim().length === 0) return;
    const { id, method, params = {} } = JSON.parse(line) as Message;
    if (method === undefined) return;
    if (id === undefined || id === null) {
      if (method === "session/cancel") cancelled.add(String(params.sessionId));
      return;
    }
    handle(method, params).then(
      (result) => send({ id, result }),
      (error: Error & { code?: number }) =>
        send({ id, error: { code: error.code ?? -32603, message: error.message } }),
    );
  })
  .on("close", () => process.exit(0));
