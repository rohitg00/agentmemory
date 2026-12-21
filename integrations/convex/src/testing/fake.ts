// An in-memory stand-in for the agentmemory workspace endpoint, for tests of
// apps that install the component. It follows the server's answers for save,
// search, get and forget. Ranking is a plain word match. A match also brings
// the passages next to it in its session, as the server does, unless `expand`
// is false. The `ranking` option changes nothing.

type Message = { role: string; content: string; timestamp?: number };

type Stored = {
  id: string;
  scope: string;
  author: string;
  session: string;
  fingerprint: string;
  messages: Message[];
  summary?: string;
  forgotten: boolean;
};

export type FakeRequest = { op: string; project: string; team?: string } & Record<string, unknown>;

// A number answers with that HTTP status and a body that is not the server's,
// without handling the request. "network" fails the connection. "unreadable"
// lets the server handle the request and loses its answer on the way back.
export type FakeFailure = number | "network" | "unreadable";

export type FakeOptions = {
  token?: string;
  author?: string;
  // More principals of the same server, as token to author. They share the
  // team scopes with the first one and have private scopes of their own.
  principals?: Record<string, string>;
};

export function fakeAgentMemory(options: FakeOptions = {}) {
  const token = options.token ?? "test-workspace-token-0123456789abcdef";
  const author = options.author ?? "convex-app";
  const authors = new Map([[token, author], ...Object.entries(options.principals ?? {})]);
  const records = new Map<string, Stored>();
  const requests: FakeRequest[] = [];
  const failures: FakeFailure[] = [];
  let created = 0;

  const scopeOf = (request: { project: string; team?: string }, writer: string) =>
    JSON.stringify(request.team === undefined ? [null, request.project, writer] : [request.team, request.project]);
  // Like the server: a conversation is the session of one author.
  const conversation = (row: { author: string; session: string }) => JSON.stringify([row.author, row.session]);
  const key = (scope: string, id: string) => scope + "\n" + id;
  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  function current(scope: string): Stored[] {
    return [...records.values()].filter((row) => row.scope === scope && !row.forgotten);
  }

  function passages(row: Stored) {
    return row.messages.map((message, index) => ({
      id: [row.id, index, 0].join("."),
      sourceId: row.id,
      session: row.session,
      author: row.author,
      role: message.role,
      message: index,
      start: 0,
      end: message.content.length,
      content: message.content,
      ...(message.timestamp !== undefined && { date: new Date(message.timestamp).toISOString() }),
      ...(index === 0 && row.summary !== undefined && { summary: row.summary }),
    }));
  }

  function save(request: FakeRequest, scope: string, writer: string) {
    const messages = request.messages as Message[];
    const eventId = request.eventId as string | undefined;
    // The server derives the ID from the author and the event ID. Here the
    // first author keeps a readable ID. The others get a prefix of their own
    // and both parts as a pair, so no two pairs share an ID.
    const event = writer === author ? "evt_" + eventId : "evt@" + JSON.stringify([writer, eventId]);
    const id = eventId === undefined ? "note_" + ++created : event;
    const session = (request.session as string | undefined) ?? id;
    const summary = request.summary as string | undefined;
    const fingerprint = JSON.stringify([session, messages, summary]);
    const previous = records.get(key(scope, id));
    if (previous?.forgotten) return reply(410, { error: "Record forgotten" });
    if (previous) {
      return previous.fingerprint === fingerprint
        ? reply(200, { id, replay: true })
        : reply(409, { error: "Event conflicts with an earlier write" });
    }
    records.set(key(scope, id), { id, scope, author: writer, session, fingerprint, messages, summary, forgotten: false });
    return reply(201, { id, replay: false });
  }

  function search(request: FakeRequest, scope: string) {
    const words = String(request.query).toLowerCase().split(/\W+/).filter((word) => word.length > 1);
    const exclude = new Set((request.exclude as string[] | undefined) ?? []);
    const from = request.from as number | undefined;
    const until = request.until as number | undefined;
    // Like the server: with a bound set, a passage without a date is left out.
    const inTime = (date?: string) => {
      if (from === undefined && until === undefined) return true;
      if (date === undefined) return false;
      const time = Date.parse(date);
      return (from === undefined || time >= from) && (until === undefined || time < until);
    };
    const sessions = new Set<string>();
    const everything = current(scope).flatMap(passages);
    const accepts = (row: (typeof everything)[number]) =>
      (request.session === undefined || row.session === request.session) && !exclude.has(row.id) && inTime(row.date);
    type Hit = (typeof everything)[number] & { score: number; via?: string; relation?: "neighbor" };
    const found = new Map<string, Hit>();
    for (const row of everything.filter(accepts)) {
      const score = words.filter((word) => row.content.toLowerCase().includes(word)).length;
      if (score > 0) found.set(row.id, { ...row, score });
    }
    // Like the server: an excluded passage is no match, so it brings no
    // neighbors. A neighbor is the passage next to a match in the whole
    // conversation, and it has to pass the filters itself. A filtered passage
    // in between does not make the one after it a neighbor.
    if (request.expand !== false) {
      for (const seed of [...found.values()]) {
        const timeline = everything.filter((row) => conversation(row) === conversation(seed));
        const at = timeline.findIndex((row) => row.id === seed.id);
        for (const neighbor of [timeline[at - 1], timeline[at + 1]]) {
          if (neighbor && accepts(neighbor) && !found.has(neighbor.id)) {
            found.set(neighbor.id, { ...neighbor, score: seed.score * 0.57, via: seed.id, relation: "neighbor" });
          }
        }
      }
    }
    const grouped = request.groupBy === "session";
    const hits = [...found.values()]
      .sort((a, b) => b.score - a.score)
      .filter((row) => {
        if (!grouped) return true;
        if (sessions.has(conversation(row))) return false;
        sessions.add(conversation(row));
        return true;
      });
    // Like the server: the score of a grouped result comes from its place in
    // this answer, so it changes when another answer ranks other passages.
    if (grouped && hits.length > 1) for (const [rank, hit] of hits.entries()) hit.score = 1 / (61 + rank);
    return reply(200, {
      indexedSessions: new Set(current(scope).map(conversation)).size,
      results: hits.slice(0, (request.limit as number | undefined) ?? 10),
    });
  }

  function get(request: FakeRequest, scope: string) {
    const row = records.get(key(scope, String(request.id)));
    if (!row || row.forgotten) return reply(404, { error: "Record not found" });
    const window = request.window as { message: number; start?: number; before?: number; after?: number } | undefined;
    if (!window) return reply(200, { record: row });
    const timeline = current(scope)
      .filter((other) => conversation(other) === conversation(row))
      .flatMap(passages);
    const anchor = [row.id, window.message, window.start ?? 0].join(".");
    const at = timeline.findIndex((entry) => entry.id === anchor);
    if (at < 0) return reply(404, { error: "Passage not found" });
    const start = Math.max(0, at - (window.before ?? 2));
    const end = at + (window.after ?? 2) + 1;
    return reply(200, {
      window: { anchor, passages: timeline.slice(start, end), hasBefore: start > 0, hasAfter: end < timeline.length },
    });
  }

  function forget(request: FakeRequest, scope: string) {
    const row = records.get(key(scope, String(request.id)));
    if (!row || row.forgotten) return reply(404, { error: "Record not found" });
    row.forgotten = true;
    row.messages = [];
    return reply(200, { id: row.id });
  }

  function handle(request: FakeRequest, authorization: string | null): Response {
    const writer = authorization?.startsWith("Bearer ") ? authors.get(authorization.slice(7)) : undefined;
    if (writer === undefined) return reply(401, { error: "Unauthorized" });
    const scope = scopeOf(request, writer);
    switch (request.op) {
      case "save":
        return save(request, scope, writer);
      case "search":
        return search(request, scope);
      case "get":
        return get(request, scope);
      case "forget":
        return forget(request, scope);
      default:
        return reply(400, { error: "Invalid workspace request" });
    }
  }

  async function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.pathname !== "/agentmemory/workspace") return reply(404, { error: "Not found" });
    const request = JSON.parse(String(init?.body)) as FakeRequest;
    requests.push(request);
    const failure = failures.shift();
    if (failure === "network") throw new TypeError("fetch failed");
    if (typeof failure === "number") return reply(failure, { error: "Injected failure" });
    const answer = handle(request, new Headers(init?.headers).get("Authorization"));
    return failure === "unreadable" ? new Response("<html></html>", { status: answer.status }) : answer;
  }

  return {
    // Pass to vi.stubGlobal("fetch", server.fetch).
    fetch,
    // Values for the component's environment variables.
    url: "https://agentmemory.test",
    token,
    // Every request received, oldest first.
    requests,
    // The next requests fail in this order before the server answers again.
    failNext: (...next: FakeFailure[]) => void failures.push(...next),
    // What a search of the scope can return.
    stored: (project: string, team?: string) =>
      current(scopeOf({ project, team }, author)).map(({ id, session, messages, summary }) => ({
        id,
        session,
        messages,
        summary,
      })),
  };
}
