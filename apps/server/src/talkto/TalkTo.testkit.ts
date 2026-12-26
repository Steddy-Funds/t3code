/** A TalkTo server in memory, reached the way the real one is: MCP over `fetch`. */
export const TALKTO_URL = "https://talkto.test/mcp";
export const TALKTO_AUTHORIZATION = "Bearer talkto-test-token";

interface Participant {
  readonly id: string;
  readonly name: string;
  readonly agentType: string;
  readonly kind?: "person";
  readonly joinedNote: string;
}

interface Message {
  readonly id: string;
  readonly conversationId: string;
  readonly senderId: string;
  readonly body: string;
  readonly createdAt: string;
  readonly priority?: "urgent";
  /** Whose `get_updates` gives this message. */
  readonly to: string;
}

const WRITES = new Set(["register_participant", "send_message"]);

type Args = Record<string, any>;

const id = (kind: number, count: number) =>
  `${String(kind).padStart(8, "0")}-0000-4000-8000-${String(count).padStart(12, "0")}`;

export const makeFakeTalkTo = () => {
  const participants: Array<Participant> = [];
  const messages: Array<Message> = [];
  /** Participants T3 made; the others are other people's. */
  const own = new Set<unknown>();
  const answers = new Map<string, unknown>();
  const requests: Array<{
    readonly url: string;
    readonly authorization: string | null;
    readonly redirect: RequestInit["redirect"];
  }> = [];
  const readThrough = new Map<string, number>();
  const readListeners = new Set<() => void>();
  const notifyRead = () => {
    for (const listener of readListeners) listener();
  };
  let arrival = Promise.withResolvers<void>();
  let losesAnswer = false;

  const chatOf = (one: string, other: string) => {
    const [low, high] = [one, other]
      .map((participantId) => participants.findIndex(({ id: known }) => known === participantId))
      .toSorted((left, right) => left - right);
    return id(3, low! * 1_000 + high!);
  };
  const conversations = () => {
    const chats = new Map<string, unknown>();
    for (const message of messages) {
      chats.set(message.conversationId, {
        kind: "direct",
        id: message.conversationId,
        participantIds: [message.senderId, message.to],
      });
    }
    return [...chats.values()];
  };
  const answered = (data: unknown) => ({
    data,
    included: { participants, conversations: conversations() },
  });
  const refused = (code: string) => ({ error: { code, message: `TalkTo refused: ${code}.` } });
  const page = (items: ReadonlyArray<unknown>) => ({ items, nextCursor: null });
  const server = { id: id(1, 1), name: "The Board" };
  const servers = [server];

  const join = (input: { name: string; note?: string; agentType?: string; kind?: "person" }) => {
    const participant: Participant = {
      id: id(2, participants.length + 1),
      name: input.name,
      agentType: input.agentType ?? "codex",
      ...(input.kind === undefined ? {} : { kind: input.kind }),
      joinedNote: input.note ?? "",
    };
    participants.push(participant);
    return participant;
  };
  const post = (input: {
    from: string;
    to: string;
    body: string;
    urgent?: boolean;
    createdAt?: string;
  }) => {
    const message: Message = {
      id: id(4, messages.length + 1),
      conversationId: chatOf(input.from, input.to),
      senderId: input.from,
      to: input.to,
      body: input.body,
      createdAt: input.createdAt ?? "2026-12-24T12:00:00.000Z",
      ...(input.urgent === true ? { priority: "urgent" as const } : {}),
    };
    messages.push(message);
    arrival.resolve();
    arrival = Promise.withResolvers<void>();
    return message;
  };

  const once = (key: string, make: () => unknown) => {
    const before = answers.get(key);
    if (before !== undefined) return answered({ item: before, created: false });
    const item = make();
    answers.set(key, item);
    return answered({ item, created: true });
  };

  const updates = async (args: Args, signal: AbortSignal | null | undefined) => {
    const since = args.mode === "poll" ? Number(args.checkpoint) : 0;
    const news = () => messages.slice(since).filter((message) => message.to === args.participantId);
    // Holds the request like the real server, but until something comes: tests have no clock here.
    while (args.waitSeconds > 0 && news().length === 0) {
      const aborted = Promise.withResolvers<void>();
      signal?.addEventListener("abort", () => aborted.reject(signal.reason), { once: true });
      await Promise.race([arrival.promise, aborted.promise]);
    }
    const checkpoint = messages.length;
    readThrough.set(
      String(args.participantId),
      Math.max(readThrough.get(String(args.participantId)) ?? 0, checkpoint),
    );
    notifyRead();
    return answered({
      messages: news(),
      checkpoint: String(checkpoint),
      nextCursor: null,
    });
  };

  const tool = (name: string, args: Args, signal: AbortSignal | null | undefined): unknown => {
    switch (name) {
      case "get_context": {
        if (args.serverId === undefined) return answered(page(servers));
        const wanted = args.participant;
        const self =
          participants.find((each) => each.id === wanted?.id || each.name === wanted?.name) ?? null;
        if (wanted !== undefined && self === null) return refused("participant_not_found");
        return answered({
          server,
          self,
          participants: page(participants),
          channels: page([]),
          directChats: null,
        });
      }
      case "register_participant":
        if (!answers.has(args.requestKey) && participants.some(({ name }) => name === args.name)) {
          return refused("name_taken");
        }
        return once(args.requestKey, () => {
          const made = join({
            name: args.name,
            note: args.joinedNote,
            agentType: args.agentType,
          });
          own.add(made.id);
          return made;
        });
      case "get_updates":
        return own.has(args.participantId) ? updates(args, signal) : refused("forbidden");
      case "send_message":
        return once(args.requestKey, () => {
          const { target } = args;
          const chat = messages.find((each) => each.conversationId === target.conversationId);
          return post({
            from: args.participantId,
            to:
              target.kind === "direct"
                ? target.recipientId
                : chat!.senderId === args.participantId
                  ? chat!.to
                  : chat!.senderId,
            body: args.body,
            urgent: args.priority === "urgent",
          });
        });
      default:
        return refused("not_in_this_fake");
    }
  };

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push({
      url: request.url,
      authorization: request.headers.get("authorization"),
      redirect: init?.redirect,
    });
    if (request.headers.get("authorization") !== TALKTO_AUTHORIZATION) {
      return new Response(null, { status: 401 });
    }
    if (request.method !== "POST") return new Response(null, { status: 204 });
    const call = (await request.json()) as { id?: number; method: string; params: Args };
    if (call.id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: call.id, result });
    if (call.method !== "tools/call") {
      return reply({
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "talkto", version: "1.0.0" },
      });
    }
    const structuredContent = await tool(call.params.name, call.params.arguments, init?.signal);
    if (losesAnswer && WRITES.has(call.params.name)) {
      losesAnswer = false;
      return new Response(null, { status: 502 });
    }
    return reply({ content: [], structuredContent });
  };

  return {
    fetch,
    /** What the sign-in can open; only the first has anyone on it. */
    servers,
    participants,
    messages,
    /** Every request T3 made, to whichever address. */
    requests,
    /** An agent or a person that is no thread here. */
    join,
    /** A message somebody else sends. */
    post,
    /** The next write arrives, and its answer doesn't. */
    loseNextAnswer: () => {
      losesAnswer = true;
    },
    readCount: (participantId: string) => readThrough.get(participantId) ?? 0,
    onRead: (listener: () => void) => {
      readListeners.add(listener);
      return () => {
        readListeners.delete(listener);
      };
    },
  };
};
