// An in-memory stand-in for the agentmemory workspace endpoint, for tests of
// apps that install the component. It follows the server's answers for save,
// search, get and forget. Ranking is a plain word match.

type Message = { role: string; content: string; timestamp?: number };

type Stored = {
  id: string;
  scope: string;
  session: string;
  fingerprint: string;
  messages: Message[];
  summary?: string;
  supersedes?: string;
  forgotten: boolean;
};

export type FakeRequest = { op: string; project: string; team?: string } & Record<string, unknown>;

// A number answers with that HTTP status. "network" fails the connection.
export type FakeFailure = number | "network";

export function fakeAgentMemory(options: { token?: string; author?: string } = {}) {
  const token = options.token ?? "test-workspace-token-0123456789abcdef";
  const author = options.author ?? "convex-app";
  const records = new Map<string, Stored>();
  const requests: FakeRequest[] = [];
  const failures: FakeFailure[] = [];
  let created = 0;

  const scopeOf = (request: FakeRequest) => JSON.stringify([request.team ?? null, request.project]);
  const key = (scope: string, id: string) => scope + "\n" + id;
  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  function current(scope: string): Stored[] {
    const all = [...records.values()].filter((row) => row.scope === scope);
    const superseded = new Set(all.flatMap((row) => (row.supersedes ? [row.supersedes] : [])));
    return all.filter((row) => !row.forgotten && !superseded.has(row.id));
  }

  function passages(row: Stored) {
    return row.messages.map((message, index) => ({
      id: [row.id, index, 0].join("."),
      sourceId: row.id,
      session: row.session,
      author,
      role: message.role,
      message: index,
      start: 0,
      end: message.content.length,
      content: message.content,
      ...(message.timestamp !== undefined && { date: new Date(message.timestamp).toISOString() }),
      ...(index === 0 && row.summary !== undefined && { summary: row.summary }),
    }));
  }

  function save(request: FakeRequest, scope: string) {
    const messages = request.messages as Message[];
    const eventId = request.eventId as string | undefined;
    const id = eventId === undefined ? "note_" + ++created : "evt_" + eventId;
    const session = (request.session as string | undefined) ?? id;
    const summary = request.summary as string | undefined;
    const supersedes = request.supersedes as string | undefined;
    const fingerprint = JSON.stringify([session, messages, summary, supersedes]);
    const previous = records.get(key(scope, id));
    if (previous?.forgotten) return reply(410, { error: "Record forgotten" });
    if (previous) {
      return previous.fingerprint === fingerprint
        ? reply(200, { id, replay: true })
        : reply(409, { error: "Event conflicts with an earlier write" });
    }
    if (supersedes !== undefined) {
      const replaced = records.get(key(scope, supersedes));
      if (!replaced || replaced.forgotten) return reply(404, { error: "Record not found" });
      if ([...records.values()].some((row) => row.scope === scope && row.supersedes === supersedes)) {
        return reply(409, { error: "Record already superseded" });
      }
    }
    records.set(key(scope, id), { id, scope, session, fingerprint, messages, summary, supersedes, forgotten: false });
    return reply(201, { id, replay: false });
  }

  function search(request: FakeRequest, scope: string) {
    const words = String(request.query).toLowerCase().split(/\W+/).filter((word) => word.length > 1);
    const exclude = new Set((request.exclude as string[] | undefined) ?? []);
    const hits = current(scope)
      .flatMap(passages)
      .filter((row) => request.session === undefined || row.session === request.session)
      .filter((row) => !exclude.has(row.id))
      .map((row) => ({ ...row, score: words.filter((word) => row.content.toLowerCase().includes(word)).length }))
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, (request.limit as number | undefined) ?? 10);
    return reply(200, { indexedSessions: new Set(current(scope).map((row) => row.session)).size, results: hits });
  }

  function get(request: FakeRequest, scope: string) {
    const row = records.get(key(scope, String(request.id)));
    if (!row || row.forgotten) return reply(404, { error: "Record not found" });
    const window = request.window as { message: number; start?: number; before?: number; after?: number } | undefined;
    if (!window) return reply(200, { record: row });
    const timeline = current(scope)
      .filter((other) => other.session === row.session)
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

  async function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.pathname !== "/agentmemory/workspace") return reply(404, { error: "Not found" });
    const request = JSON.parse(String(init?.body)) as FakeRequest;
    requests.push(request);
    const failure = failures.shift();
    if (failure === "network") throw new TypeError("fetch failed");
    if (failure !== undefined) return reply(failure, { error: "Injected failure" });
    const authorization = new Headers(init?.headers).get("Authorization");
    if (authorization !== "Bearer " + token) return reply(401, { error: "Unauthorized" });
    const scope = scopeOf(request);
    switch (request.op) {
      case "save":
        return save(request, scope);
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
      current(JSON.stringify([team ?? null, project])).map(({ id, session, messages, summary }) => ({
        id,
        session,
        messages,
        summary,
      })),
  };
}
