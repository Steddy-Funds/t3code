import * as NodeReadline from "node:readline";

interface Message {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: {
    readonly sessionId?: string;
    readonly mcpServers?: ReadonlyArray<McpServer>;
    readonly prompt?: ReadonlyArray<{ readonly text?: string }>;
  };
}
interface McpServer {
  readonly env?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

const send = (message: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
let bridge: Record<string, string> = {};
let stopWork = () => {};

async function callTool(name: string, args: object) {
  const { T3_ACP_MCP_ENDPOINT: endpoint, T3_ACP_MCP_AUTHORIZATION: authorization } = bridge;
  if (endpoint === undefined || authorization === undefined)
    throw new Error("The session came without T3's MCP server.");
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization,
  };
  const post = async (body: object) => {
    // oxlint-disable-next-line effecttsgo/global-fetch -- a stand-alone ACP agent the server spawns
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    });
    const session = response.headers.get("mcp-session-id");
    if (session !== null) headers["mcp-session-id"] = session;
    const text = await response.text();
    if (!response.ok || text.includes('"error"') || text.includes('"isError":true'))
      throw new Error(`MCP answered ${response.status}: ${text.slice(0, 400)}`);
  };
  await post({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "offering-agent", version: "1.0.0" },
    },
  });
  await post({ method: "notifications/initialized" });
  await post({
    id: 2,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

async function play(sessionId: string, prompt: string) {
  const says = (text: string) =>
    send({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      },
    });
  const delegated = /\[delegate "(.*?)"\]/s.exec(prompt)?.[1];
  if (delegated !== undefined) {
    await callTool("delegate_task", { task: delegated });
    return says("An agent is on it.");
  }
  if (prompt.includes("Work until you are stopped."))
    return new Promise<void>((resolve) => {
      stopWork = resolve;
    });
  const offered = /\[offer (\[.*?\])\]/s.exec(prompt)?.[1];
  if (offered === undefined) return says("Merged. The release goes out tonight.");
  await callTool("t3_quick_actions", { actions: JSON.parse(offered) });
  says("The release is ready and its checks passed. Shall I merge it?");
}

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line) as Message;
  if (method === "session/cancel") return stopWork();
  if (id === undefined || method === undefined) return;
  if (method === "initialize")
    return send({
      id,
      result: { protocolVersion: 1, agentCapabilities: {} },
    });
  if (method === "session/new") {
    bridge = Object.fromEntries(
      (params?.mcpServers ?? []).flatMap(({ env }) =>
        (env ?? []).map(({ name, value }) => [name, value]),
      ),
    );
    return send({ id, result: { sessionId: "offering-session" } });
  }
  if (method !== "session/prompt") return send({ id, result: {} });
  const prompt = (params?.prompt ?? []).map(({ text }) => text ?? "").join("\n");
  void play(params?.sessionId ?? "", prompt).then(
    () => send({ id, result: { stopReason: "end_turn" } }),
    (error: unknown) => send({ id, error: { code: -32_000, message: String(error) } }),
  );
});
