import * as vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { renderViewerDocument } from "../src/viewer/document.js";
import { isGraphExtractionEnabled } from "../src/config.js";

function htmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function loadViewerSandbox(origin = "http://localhost:3113") {
  const rendered = renderViewerDocument();
  expect(rendered.found).toBe(true);
  if (!rendered.found) throw new Error("viewer document not found");

  const scriptMatch = rendered.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
  expect(scriptMatch).not.toBeNull();
  if (!scriptMatch) throw new Error("viewer script not found");

  const elements = new Map<string, any>();
  const createMockElement = (id = "") => {
    const attributes = new Map<string, string>();
    const classes = new Set<string>();
    const listeners = new Map<string, Array<(event?: unknown) => void>>();
    return {
      id,
      innerHTML: "",
      textContent: "",
      value: "",
      checked: false,
      dataset: {},
      style: {},
      listeners,
      classList: {
        add: (name: string) => classes.add(name),
        remove: (name: string) => classes.delete(name),
        contains: (name: string) => classes.has(name),
        toggle: (name: string, force?: boolean) => {
          const enabled = force ?? !classes.has(name);
          if (enabled) classes.add(name);
          else classes.delete(name);
          return enabled;
        },
      },
      addEventListener: (type: string, handler: (event?: unknown) => void) => {
        const current = listeners.get(type) || [];
        current.push(handler);
        listeners.set(type, current);
      },
      getAttribute: (name: string) => attributes.get(name) ?? null,
      setAttribute: (name: string, value: unknown) => {
        attributes.set(name, String(value));
      },
      removeAttribute: (name: string) => {
        attributes.delete(name);
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      closest: () => null,
    };
  };
  const getElement = (id: string) => {
    if (!elements.has(id)) elements.set(id, createMockElement(id));
    return elements.get(id);
  };

  const tabs = [
    "dashboard",
    "memories",
    "lessons",
    "crystals",
    "graph",
    "sessions",
    "timeline",
    "actions",
    "replay",
    "activity",
    "profile",
    "health",
    "audit",
  ];
  const tabButtons = tabs.map((tab) => ({ ...createMockElement(), dataset: { tab } }));
  const views = tabs.map((tab) => ({ ...createMockElement(`view-${tab}`), id: `view-${tab}` }));
  const checkboxes = [createMockElement(), createMockElement()].map((el) => ({ ...el, checked: false }));
  const querySelectorAll = (selector: string) => {
    if (selector === ".tab-bar button[data-tab]") return tabButtons;
    if (selector === ".view") return views;
    if (selector === 'input[type="checkbox"]') return checkboxes;
    return [];
  };

  const document = {
    documentElement: { dataset: {} },
    body: createMockElement("body"),
    createElement: () => {
      let text = "";
      return {
        set textContent(value: unknown) {
          text = String(value ?? "");
        },
        get innerHTML() {
          return htmlEscape(text);
        },
      };
    },
    getElementById: getElement,
    querySelectorAll,
    addEventListener: () => {},
  };

  const sandbox: Record<string, any> = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    document,
    window: {
      location: new URL(origin),
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
    },
    history: { replaceState: () => {}, pushState: () => {} },
    location: {
      hash: "",
      pathname: "/",
      search: "",
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    sessionStorage: (() => {
      const values = new Map<string, string>();
      return {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      };
    })(),
    fetch: async () => ({ ok: false, status: 404, body: null, json: async () => ({}) }),
    AbortController: class AbortController { signal = { aborted: false }; abort() { this.signal.aborted = true; } },
    TextDecoder: class TextDecoder { decode() { return ""; } },
    navigator: { userAgent: "vitest" },
    Element: function Element() {},
    alert: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    URLSearchParams,
    AbortSignal: { timeout: () => ({}) },
    Date,
    Math,
    Promise,
    JSON,
    Array,
    Object,
    Map,
    Set,
    String,
    Number,
    parseInt,
    encodeURIComponent,
    queueMicrotask,
    performance: { now: () => 0 },
  };

  const scriptWithoutAutoStart = scriptMatch[1];

  vm.createContext(sandbox);
  try { vm.runInContext(scriptWithoutAutoStart, sandbox); } catch (err) { console.error("sandbox script failure", (err as Error).message, (err as Error).stack, scriptWithoutAutoStart.length, scriptWithoutAutoStart.slice(-700)); throw err; }

  return { sandbox, getElement };
}

describe("viewer session rendering", () => {
  it("the graph setup instructions enable extraction in the daemon", () => {
    const { sandbox } = loadViewerSandbox();
    vi.stubEnv("GRAPH_EXTRACTION_ENABLED", "false");
    try {
      expect(isGraphExtractionEnabled()).toBe(false);
      for (const line of sandbox.GRAPH_LLM_SETUP.split("\n")) {
        const flag = /^export ([A-Z_]+)=true$/.exec(line);
        if (flag) vi.stubEnv(flag[1], "true");
      }
      expect(isGraphExtractionEnabled()).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("cancels pending searches during text composition and searches the committed text once", () => {
    const { sandbox } = loadViewerSandbox();
    const input = Object.assign(new EventTarget(), { value: "old" });
    const searches: string[] = [];
    vi.useFakeTimers();
    try {
      Object.assign(sandbox, { setTimeout, clearTimeout });
      sandbox.bindImeSafeSearch(input, 200, (value: string) => searches.push(value));
      input.dispatchEvent(new Event("input"));
      input.dispatchEvent(new Event("compositionstart"));
      input.value = "新";
      input.dispatchEvent(Object.assign(new Event("input"), { isComposing: true }));
      vi.advanceTimersByTime(250);
      expect(searches).toEqual([]);

      input.value = "新規";
      input.dispatchEvent(new Event("compositionend"));
      input.dispatchEvent(new Event("input"));
      vi.advanceTimersByTime(250);
      expect(searches).toEqual(["新規"]);
      input.value = "next";
      input.dispatchEvent(new Event("input"));
      vi.advanceTimersByTime(250);
      expect(searches).toEqual(["新規", "next"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["https://memory.example", "http://memory.example"])(
    "uses the reverse proxy origin for REST and live updates at %s",
    async (origin) => {
      const { sandbox } = loadViewerSandbox(origin);
      const requested: string[] = [];
      sandbox.fetch = async (url: string) => {
        requested.push(url);
        return { ok: true, json: async () => ({ ok: true }) };
      };
      await sandbox.apiGet("health");
      expect(requested).toEqual([origin + "/agentmemory/health"]);
      expect(sandbox.LIVE_EVENTS_URL).toBe(origin + "/agentmemory/viewer/events");
    },
  );

  it("keeps a failed endpoint's diagnostic body only when the caller requests it", async () => {
    const { sandbox } = loadViewerSandbox();
    const detail = { status: "unhealthy" };
    sandbox.fetch = async () => ({ ok: false, status: 503, json: async () => detail });
    expect(await sandbox.apiGet("health")).toBeNull();
    expect(await sandbox.api("health", { readErrorBody: true })).toEqual(detail);
  });

  it("attaches the saved viewer bearer to API calls", async () => {
    const { sandbox } = loadViewerSandbox();
    const requests: Array<{ url: string; opts: { headers?: Record<string, string> } }> = [];
    sandbox.sessionStorage.setItem("agentmemory-viewer-token:http://localhost:3113", "viewer-secret");
    sandbox.fetch = async (url: string, opts: { headers?: Record<string, string> }) => {
      requests.push({ url, opts });
      return { ok: true, json: async () => ({ ok: true }) };
    };

    await sandbox.apiGet("health");

    expect(requests).toHaveLength(1);
    expect(requests[0].opts.headers?.Authorization).toBe("Bearer viewer-secret");
  });

  it("does not send a secret stored for a different API base", async () => {
    const { sandbox } = loadViewerSandbox();
    const requests: Array<{ url: string; opts: { headers?: Record<string, string> } }> = [];
    sandbox.sessionStorage.setItem("agentmemory-viewer-token:http://localhost:4444", "other-secret");
    sandbox.sessionStorage.setItem("agentmemory-viewer-token", "legacy-secret");
    sandbox.fetch = async (url: string, opts: { headers?: Record<string, string> }) => {
      requests.push({ url, opts });
      return { ok: true, json: async () => ({ ok: true }) };
    };

    await sandbox.apiGet("health");

    expect(requests).toHaveLength(1);
    expect(requests[0].url.startsWith("http://localhost:3113/")).toBe(true);
    expect(requests[0].opts.headers?.Authorization).toBeUndefined();
  });

  it("shows where to find AGENTMEMORY_SECRET after a viewer auth failure", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    sandbox.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });

    await sandbox.apiGet("health");

    const prompt = getElement("viewer-auth");
    expect(prompt.classList.contains("open")).toBe(true);
    expect(prompt.innerHTML).toContain("AGENTMEMORY_SECRET");
    expect(prompt.innerHTML).toContain("unlock viewer API access");
    expect(prompt.innerHTML).not.toContain("fly logs");
    expect(prompt.innerHTML).not.toContain("/data/.hmac");
  });

  it("guides an empty workspace through the actual agent-specific setup options", () => {
    const { sandbox, getElement } = loadViewerSandbox();
    sandbox.store.snapshot = { version: "1", restPort: 7531 };
    sandbox.store.counts = { sessions: 0, memories: 0, observations: 0 };
    sandbox.renderDashboard();
    const dashboard = getElement("view-dashboard");
    expect(dashboard.innerHTML).toContain("Connect your first agent");
    expect(dashboard.innerHTML).toContain("connect claude-code --with-hooks");
    expect(dashboard.innerHTML).toContain("http://localhost:7531");
    expect(dashboard.innerHTML).toContain("Runtime health");
    expect(dashboard.innerHTML).not.toContain("Across all projects");

    for (const [name, cmd] of [
      ["Codex", "connect codex --with-hooks"],
      ["Cursor", "connect cursor"],
      ["HTTP API", "/agentmemory/remember"],
      ["Demo", "demo --port 7531"],
    ]) {
      const choice = sandbox.setupOptions.findIndex((option: { label: string }) => option.label === name);
      sandbox.state.dashboard.setup = choice;
      sandbox.renderDashboard();
      expect(dashboard.innerHTML).toContain(cmd);
      if (name === "Cursor") expect(dashboard.innerHTML).not.toContain("--with-hooks");
    }
  });

  it("uses a shell variable instead of exposing the viewer token in HTTP setup", () => {
    const { sandbox } = loadViewerSandbox();
    const option = sandbox.setupOptions.find((item: { label: string }) => item.label === "HTTP API");
    expect(sandbox.setupInstructions(option)).not.toContain("Authorization");
    sandbox.setViewerToken("viewer-test-credential", false);
    const example = sandbox.setupInstructions(option);
    expect(example).toContain("Authorization: Bearer $AGENTMEMORY_SECRET");
    expect(example).not.toContain("viewer-test-credential");
  });

  it("opens a linked crystal outside the newest 100 without fetching the whole collection", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    const latest = Array.from({ length: 100 }, (_, i) => ({ id: "recent_" + i }));
    sandbox.store.loaded.crystal = sandbox.store.loaded.lesson = true;
    sandbox.replaceBucket("crystal", latest);
    const paths: string[] = [];
    sandbox.apiGet = async (path: string) => {
      paths.push(path);
      return { crystals: [{ id: "old / 1", narrative: "Earlier work" }] };
    };
    await sandbox.switchTab("crystals", { id: "old / 1" });
    const view = getElement("view-crystals");
    expect(paths).toEqual(["crystals?crystalId=old%20%2F%201"]);
    expect(view.innerHTML).toContain('data-crystal-id="old / 1"');
    expect(view.innerHTML).toContain("Earlier work");
    await sandbox.switchTab("crystals", { id: "missing" });
    expect(view.innerHTML).toContain("Crystal not found");
    expect(view.innerHTML).not.toContain("data-crystal-id");
    expect(view.innerHTML).not.toContain("crystal-retry");
  });

  it("retries a failed linked crystal without leaving its route or reloading the collection", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    sandbox.store.loaded.crystal = sandbox.store.loaded.lesson = true;
    const paths: string[] = [];
    const retry = pendingResponse();
    sandbox.fetch = async (url: string) => {
      paths.push(url);
      return paths.length === 1 ? { ok: false, status: 503 } : retry.promise;
    };
    const id = "old / 1";
    await sandbox.switchTab("crystals", { id });
    await new Promise(resolve => setImmediate(resolve));
    const view = getElement("view-crystals");
    expect(view.innerHTML).toContain("Could not load this crystal");
    expect(view.innerHTML).toContain('data-action="crystal-retry"');
    expect(view.innerHTML).toContain('href="#crystals"');
    sandbox.renderCrystals();
    expect(paths).toHaveLength(1);
    sandbox.handlePageAction("crystal-retry", getElement("retry"));
    expect(view.innerHTML).toContain("Loading crystal");
    expect(view.innerHTML).not.toContain("crystal-retry");
    sandbox.renderCrystals();
    retry.resolve({ ok: true, json: async () => ({ crystals: [{ id, narrative: "Recovered" }] }) });
    await new Promise(resolve => setImmediate(resolve));
    expect(paths).toEqual([expect.stringContaining("crystals?crystalId=old%20%2F%201"), paths[0]]);
    expect(sandbox.state.crystals.selectedId).toBe(id);
    expect(view.innerHTML).toContain("Recovered");
    expect(view.innerHTML).not.toContain("crystal-retry");
  });

  it("ignores a late crystal lookup after following a different link", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    sandbox.store.loaded.crystal = sandbox.store.loaded.lesson = true;
    const pending = pendingResponse();
    sandbox.apiGet = () => pending.promise;
    await sandbox.switchTab("crystals", { id: "first" });
    sandbox.apiGet = async () => ({ crystals: [{ id: "second" }] });
    await sandbox.switchTab("crystals", { id: "second" });
    pending.resolve({ crystals: [{ id: "first" }] });
    await pending.promise;
    expect(getElement("view-crystals").innerHTML).toContain('data-crystal-id="second"');
    expect(sandbox.store.entities.crystal.first).toBeUndefined();
  });

  it("copies the current API endpoint with hook setup on an empty Sessions page", () => {
    const { sandbox, getElement } = loadViewerSandbox();
    const command = "npx -y @agentmemory/agentmemory@latest connect claude-code --with-hooks";
    sandbox.store.loaded.session = true;
    sandbox.store.snapshot = { restPort: 7531 };
    sandbox.renderSessions();
    expect(getElement("session-list").innerHTML).toContain(
      `data-copy="${sandbox.esc("export AGENTMEMORY_URL='http://localhost:7531'")}\n${command}"`,
    );
    sandbox.store.snapshot.restPort = 3111;
    sandbox.renderSessions();
    expect(getElement("session-list").innerHTML).toContain(`data-copy="${command}"`);
  });

  it("opens recent memories from the overview, omitting past versions and escaping project data", () => {
    const { sandbox, getElement } = loadViewerSandbox();
    sandbox.store.snapshot = { version: "1" };
    sandbox.store.counts = { memories: 0, sessions: 0 };
    sandbox.replaceBucket("memory", [
      { id: "old", content: "outdated", isLatest: false },
      { id: "fresh", content: "Use <pnpm> in this project", project: "/work/<app>", isLatest: true },
    ]);
    sandbox.renderDashboard();
    const html = getElement("view-dashboard").innerHTML;
    expect(html).toContain('href="#memories/fresh"');
    expect(html).toContain("Use &lt;pnpm&gt;");
    expect(html).toContain("&lt;app&gt;");
    expect(html).not.toContain("outdated");
    expect(html).not.toContain("Connect your first agent");
  });

  it("drops sessions without an id instead of throwing, and renders the rest", () => {
    const { sandbox, getElement } = loadViewerSandbox();
    sandbox.store.snapshot = { version: "1" };
    sandbox.store.counts = { sessions: 2, activeSessions: 2, memories: 0, latestMemories: 0 };
    sandbox.replaceBucket("session", [
      { status: "active", observationCount: 3, startedAt: "2026-05-13T12:00:00Z" },
      { id: "ses_ok", project: "/work/web-app", status: "active", observationCount: 2, startedAt: "2026-05-13T13:00:00Z" },
    ]);
    sandbox.store.loaded.session = true;
    expect(Object.keys(sandbox.store.entities.session)).toEqual(["ses_ok"]);

    expect(() => sandbox.renderDashboard()).not.toThrow();
    expect(getElement("view-dashboard").innerHTML).toContain("web-app");
  });

  it("identifies capped previews without claiming every prompt was cut off", () => {
    const { sandbox } = loadViewerSandbox();
    const head = (firstPrompt: string) => sandbox.sessionHeadHtml({ id: "test", firstPrompt }, { obs: [] });
    expect(head("x".repeat(200))).toContain("up to 200 characters");
    expect(head("x".repeat(199))).not.toContain("up to 200 characters");
  });

  it("hides runs that recorded nothing until asked, and says when a session has no end", () => {
    const { sandbox, getElement } = loadViewerSandbox();
    const quiet = { id: "work", project: "/src/shop", title: "Fix the cart total", status: "active", startedAt: "2026-01-01T10:00:00Z", observationCount: 3 };
    sandbox.store.loaded.session = true;
    sandbox.replaceBucket("session", [quiet, { id: "empty", project: "/src/shop", status: "completed", startedAt: "2026-01-01T09:00:00Z" }]);
    sandbox.renderSessions();
    const list = getElement("session-list");
    expect(list.innerHTML).toContain("Fix the cart total");
    expect(list.innerHTML).toContain("1 session recorded nothing and is hidden");
    expect(list.innerHTML).not.toContain('data-session-id="empty"');
    sandbox.handleSessionAction("ses-toggle-empty", getElement("toggle"));
    expect(list.innerHTML).toContain('data-session-id="empty"');

    const head = (session: unknown) => sandbox.sessionHeadHtml(session, { obs: [] });
    expect(head(quiet)).toContain("no end was recorded");
    expect(head({ ...quiet, updatedAt: new Date().toISOString() })).toContain("still running; updates live");
  });

  it("shows a quiet session as idle in its panel too, and redraws the lists when one goes quiet", () => {
    const { sandbox } = loadViewerSandbox();
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    const badge = { outerHTML: "" };
    sandbox.document.querySelector = (selector: string) => (selector === "#session-detail .badge" ? badge : null);
    sandbox.replaceBucket("session", [
      { id: "quiet", status: "active", startedAt: hoursAgo(5), observationCount: 1 },
      { id: "busy", status: "active", startedAt: hoursAgo(0), observationCount: 1 },
    ]);
    const open = (id: string) => {
      sandbox.state.sessions.detail = sandbox.newSessionDetail(id);
      sandbox.renderSessionHead();
      return badge.outerHTML;
    };
    expect(open("quiet")).toContain(">idle</span>");
    expect(open("busy")).toContain(">active</span>");

    sandbox.redrawIdleSessions();
    sandbox.tabDirty.sessions = false;
    sandbox.redrawIdleSessions();
    expect(sandbox.tabDirty.sessions).toBe(false);
    sandbox.store.entities.session.busy.startedAt = hoursAgo(2);
    sandbox.redrawIdleSessions();
    expect(sandbox.tabDirty.sessions).toBe(true);
  });

  it("shows the name of the summary again when the server could not forget after all", () => {
    const { sandbox } = loadViewerSandbox();
    const stored = { id: "s1", title: "call Ada", titleAt: "2026-12-19T09:00:00Z" };
    sandbox.replaceBucket("session", [{ ...stored, summary: { title: "Cart fixed", createdAt: "2026-12-19T10:00:00Z" } }]);
    const nameAfter = (session: unknown) => {
      sandbox.handleLiveEvent("session.updated", { session });
      return sandbox.sessionDisplayName(sandbox.store.entities.session.s1);
    };
    expect(nameAfter(stored)).toBe("Cart fixed");
    expect(nameAfter({ ...stored, forgottenAt: "2026-12-19T11:00:00Z" })).toBe("call Ada");
    expect(nameAfter(stored)).toBe("Cart fixed");
  });

  it("says which sessions it counted as running when more are stored than loaded", () => {
    const { sandbox } = loadViewerSandbox();
    sandbox.replaceBucket("session", [
      { id: "busy", status: "active", startedAt: new Date().toISOString() },
      { id: "old", status: "active", startedAt: "2026-01-01T00:00:00Z" },
    ]);
    sandbox.store.counts = { sessions: 2 };
    expect(sandbox.runningSessionsText()).toBe("1 running now");
    sandbox.store.counts = { sessions: 101 };
    expect(sandbox.runningSessionsText()).toBe("1 running in the latest 2");
  });

  it("draws every relation a graph has, and explains a graph that has none", () => {
    const { sandbox, getElement } = loadViewerSandbox();
    const graph = sandbox.state.graph;
    sandbox.document.querySelector = () => getElement("graph-page");
    graph.loaded = true;
    graph.nodeMap = Object.fromEntries(["cart.ts", "tax.ts", "readme.md"].map((id) => [id, { id, name: id, type: "file" }]));
    graph.edgeMap = { one: { id: "one", sourceNodeId: "cart.ts", targetNodeId: "tax.ts", type: "related_to" } };
    sandbox.renderGraphStage();
    expect(getElement("graph-stage-msg").innerHTML).toBe("");
    graph.edgeMap = {};
    graph.rev++;
    sandbox.renderGraphStage();
    expect(getElement("graph-stage-msg").innerHTML).toContain("Nothing is linked yet");
    expect(getElement("graph-stage-msg").innerHTML).toContain("Show the 3 names anyway");
  });

  it("restores only the same visible Replay row after the picker is replaced", () => {
    const { sandbox, getElement } = loadViewerSandbox();
    sandbox.store.loaded.session = true;
    sandbox.replaceBucket("session", [{ id: "keep", observationCount: 1 }, { id: "other", observationCount: 1 }]);
    sandbox.document.querySelector = () => getElement("replay-clear");
    sandbox.CSS = { escape: sandbox.cssEscape };
    const view = getElement("view-replay");
    const row = getElement("row");
    row.setAttribute("data-action", "replay-select");
    row.setAttribute("data-session-id", "keep");
    row.focus = () => { sandbox.document.activeElement = row; };
    view.contains = (element: unknown) => element === row;
    Object.defineProperty(view, "innerHTML", { set() { sandbox.document.activeElement = null; } });
    view.querySelector = (selector: string) =>
      selector.includes('data-session-id="keep"') && getElement("replay-results").innerHTML.includes('data-session-id="keep"') ? row : null;

    row.focus();
    sandbox.renderReplay();
    expect(sandbox.document.activeElement).toBe(row);
    sandbox.state.replay.search = "other";
    sandbox.renderReplay();
    expect(sandbox.document.activeElement).toBeNull();
  });

  it("renders sessions without a project, and switches tabs", () => {
    const { sandbox, getElement } = loadViewerSandbox();
    sandbox.store.snapshot = { version: "1" };
    sandbox.replaceBucket("session", [{ id: "ses_no_project_123456", status: "active", observationCount: 1, startedAt: "2026-05-13T12:00:00Z" }]);
    sandbox.store.loaded.session = true;

    expect(() => sandbox.renderSessions()).not.toThrow();
    expect(getElement("session-list").innerHTML).toContain("123456");

    const tabButtons = sandbox.document.querySelectorAll(".tab-bar button[data-tab]");
    expect(tabButtons.length).toBeGreaterThan(0);
    expect(() => sandbox.switchTab("sessions")).not.toThrow();
    expect(tabButtons.some((button: any) => button.classList.contains("active"))).toBe(true);
  });
});

function pendingResponse() {
  let resolve!: (result: unknown) => void;
  const promise = new Promise((accept) => { resolve = accept; });
  return { promise, resolve };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

// Starts a request and gives the way to answer it later.
async function slowRequest(sandbox: any, start: (viewer: any) => unknown) {
  const request = pendingResponse();
  sandbox.apiGet = () => request.promise;
  const pending = start(sandbox);
  await settled();
  return async (result: unknown) => {
    request.resolve(result);
    await pending;
    await settled();
  };
}

const sessionLists: Array<[string, (viewer: any) => Promise<unknown>]> = [
  ["a filtered list", (viewer) => { viewer.state.sessions.filters.project = "shop"; return viewer.applySessionFilters(); }],
  ["the next page", (viewer) => { viewer.state.sessions.nextCursor = "page-2"; return viewer.loadMoreSessions(); }],
  ["the newest sessions", (viewer) => viewer.loadRecentObservations()],
  ["the first list", (viewer) => {
    viewer.store.loaded.session = false;
    viewer.openBootGate();
    return viewer.ensureLoaded("session");
  }],
];

function memoryViewer() {
  const viewer = loadViewerSandbox();
  const { sandbox, getElement } = viewer;
  sandbox.store.loaded.memory = true;
  sandbox.state.activeTab = "memories";
  getElement("view-memories").querySelector = (selector: string) =>
    selector === ".memories-layout" ? getElement("memories-layout") : null;
  return viewer;
}

describe("viewer detail sections", () => {
  it("keeps the memory tab and draft on refresh and starts a different record on Details", () => {
    const { sandbox, getElement } = memoryViewer();
    const state = sandbox.state.memories;
    state.selectedId = "m1";
    state.editing = { id: "m1", content: "Draft <text>", type: "fact" };
    const mem = { id: "m1", title: "<Retry policy>", content: "Retry once", sessionIds: ["s1"], sourceObservationIds: ["o1"] };
    const panel = getElement("memory-detail");
    sandbox.replaceBucket("memory", [mem, { id: "m2", content: "Next", title: "Next" }]);
    sandbox.renderMemoryDetailPanel();
    expect(panel.innerHTML).toContain('>&lt;Retry policy&gt;</h2>');
    expect(panel.innerHTML).toContain('role="tablist" aria-label="Memory sections"');
    expect(panel.innerHTML).toContain('aria-controls="mem-details" aria-selected="true" tabindex="0"');
    expect(panel.innerHTML).toContain('aria-labelledby="mem-sources-tab" tabindex="0" hidden');
    expect(panel.innerHTML).toContain('href="#sessions/s1?obs=o1"');
    expect(panel.innerHTML).toContain('Draft &lt;text&gt;');

    sandbox.selectInspectorTab("memories", 1, true);
    sandbox.renderMemoryDetailPanel();
    expect(panel.innerHTML).toContain('aria-controls="mem-sources" aria-selected="true" tabindex="0"');
    expect(panel.innerHTML).toContain('Draft &lt;text&gt;');
    state.selectedId = "m2";
    sandbox.renderMemoryDetailPanel();
    expect(panel.innerHTML).toContain('aria-controls="mem-details" aria-selected="true" tabindex="0"');
    expect(panel.innerHTML).not.toContain("Draft");
    expect(panel.innerHTML).not.toContain('class="memory-title"');
  });

  it("compares saved versions without replacing the open editor", () => {
    const { sandbox, getElement } = memoryViewer();
    sandbox.replaceBucket("memory", [
      { id: "v1", version: 1, content: "Use one retry" },
      { id: "v2", parentId: "v1", version: 2, content: "Use two retries" },
      { id: "v3", parentId: "v2", version: 3, content: "Use three retries" },
    ]);
    sandbox.state.memories.selectedId = "v3";
    const editor = getElement("mem-edit-text");
    editor.focus = () => { sandbox.document.activeElement = editor; };
    sandbox.startMemoryEdit("v3");
    sandbox.selectInspectorTab("memories", 2, false);
    editor.value = "Unsaved";
    editor.listeners.get("input")[0]();
    const change = getElement("change");
    change.setAttribute("data-memory-id", "v2");
    sandbox.handleMemoryAction("mem-diff", change);
    expect(getElement("mem-history").innerHTML).toContain("Changes from v1 to v2");
    expect(sandbox.state.memories.editing.content).toBe("Unsaved");
    expect(sandbox.state.memories.inspector.index).toBe(2);
  });

  it("shows the saved summary once above session metadata when the first prompt is absent", () => {
    const { sandbox } = loadViewerSandbox();
    const html = sandbox.sessionHeadHtml({ id: "s1", summary: "Added retries" }, { obs: [] });
    expect(html.match(/Added retries/g)).toHaveLength(1);
    expect(html.indexOf("Added retries")).toBeLessThan(html.indexOf('data-action="ses-summarize"'));
    expect(html.indexOf("Added retries")).toBeLessThan(html.indexOf('class="mem-meta"'));
  });

  it("wraps keyboard selection, moves focus and leaves nested keys and filters alone", () => {
    const { sandbox, getElement } = loadViewerSandbox();
    const list = getElement("sessions-inspector");
    list.dataset.inspector = "sessions";
    const ids = ["ses-head", "ses-obs", "ses-produced"];
    const tabs = ids.map((id, i) => {
      const tab = getElement(id + "-tab");
      tab.dataset.inspectorTab = String(i);
      tab.parentElement = list;
      tab.setAttribute("aria-controls", id);
      tab.focus = () => { sandbox.document.activeElement = tab; };
      return tab;
    });
    list.querySelectorAll = () => tabs;
    const detail = sandbox.newSessionDetail("s1");
    detail.type = "edit";
    sandbox.state.sessions.detail = detail;
    sandbox.state.sessions.selectedId = "s1";
    const requests: string[] = [];
    sandbox.apiGet = (path: string) => requests.push(path);
    sandbox.selectInspectorTab("sessions", 1, true);
    expect(list.classList.contains("from-pointer")).toBe(true);
    expect(ids.map((id) => getElement(id).hidden)).toEqual([true, false, true]);
    for (const [index, key, next] of [[1, "End", 2], [2, "ArrowRight", 0], [0, "ArrowLeft", 2], [2, "Home", 0]] as const) {
      sandbox.inspectorKeydown({ target: tabs[index], key, preventDefault() {} });
      expect(list.classList.contains("from-pointer")).toBe(false);
      expect(sandbox.document.activeElement).toBe(tabs[next]);
      expect(tabs.filter((tab) => tab.tabIndex === 0)).toEqual([tabs[next]]);
      expect(tabs[next].getAttribute("aria-selected")).toBe("true");
      expect(ids.filter((id) => !getElement(id).hidden)).toEqual([ids[next]]);
    }
    sandbox.inspectorKeydown({ target: getElement("ses-obs-type"), key: "ArrowRight" });
    expect(sandbox.document.activeElement).toBe(tabs[0]);
    expect(detail.type).toBe("edit");
    expect(requests).toEqual([]);
  });

  it("opens the linked event in a new or existing inspector, including a filtered session", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    Object.assign(sandbox.store.loaded, { session: true, lesson: true, crystal: true });
    sandbox.replaceBucket("session", [{ id: "s1", project: "/app", status: "active" }]);
    sandbox.document.querySelector = () => null;
    const paths: string[] = [];
    sandbox.apiGet = async (path: string) => {
      paths.push(path);
      if (path.startsWith("memories")) return { memories: [] };
      const params = new URLSearchParams(path.split("?")[1]);
      const observations = [
        { id: "event1", type: "edit", importance: 8 },
        { id: "event2", type: "read", importance: 7 },
        { id: "event3", type: "read", importance: 4 },
      ].filter((o) => (!params.has("type") || params.get("type") === o.type) && o.importance >= Number(params.get("minImportance")));
      return { observations, total: observations.length };
    };
    const revealed: string[] = [];
    for (const id of ["event1", "event2"]) getElement("obs-" + id).scrollIntoView = () => revealed.push(id);
    const open = async (id: string) => {
      revealed.length = 0;
      const route = sandbox.parseRoute("#sessions/s1?obs=" + id);
      await sandbox.switchTab(route.tab, { ...route, skipRoute: true });
      await new Promise((resolve) => setImmediate(resolve));
      expect(sandbox.state.sessions.inspector.index).toBe(1);
      expect(getElement("ses-obs").innerHTML).toContain('class="obs-item focus" id="obs-' + id + '"');
      expect(revealed.at(-1)).toBe(id);
    };
    await open("event1");
    expect(getElement("session-detail").innerHTML).toContain('aria-controls="ses-obs" aria-selected="true"');
    sandbox.selectInspectorTab("sessions", 2, false);
    await open("event2");
    expect(paths).toHaveLength(2);
    sandbox.setSessionObsFilter("read", 7);
    await new Promise((resolve) => setImmediate(resolve));
    expect(paths.at(-1)).toContain("&type=read&minImportance=7");
    const detail = sandbox.state.sessions.detail;
    expect(detail.obs).toMatchObject([{ id: "event2" }]);
    const filteredRequests = paths.length;
    await open("event2");
    expect(paths).toHaveLength(filteredRequests);
    expect(detail).toMatchObject({ type: "read", minImp: 7 });
    await open("event1");
    expect(paths).toHaveLength(filteredRequests + 1);
    expect(detail).toMatchObject({ type: "", minImp: 0 });
    expect(paths.at(-1)).not.toContain("&type=");
    expect(paths.at(-1)).not.toContain("&minImportance=");
  });

  it("keeps live event counts and type options current while another section is open", () => {
    const { sandbox, getElement } = loadViewerSandbox();
    const sessions = sandbox.state.sessions;
    sessions.selectedId = "s1";
    sessions.detail = sandbox.newSessionDetail("s1");
    sessions.detail.loading = false;
    sandbox.state.activeTab = "sessions";
    sandbox.selectInspectorTab("sessions", 2, false);
    sandbox.liveSessionObservation({ id: "first", sessionId: "s1", type: "file_read" });
    const events = getElement("ses-obs");
    expect(events.innerHTML).toContain('<option value="file_read">file read</option>');
    expect(events.innerHTML).toContain('id="ses-obs-count">1</span>');
    getElement("ses-obs-list").insertAdjacentHTML = () => {};
    sandbox.liveSessionObservation({ id: "second", sessionId: "s1", type: "file_read" });
    expect(getElement("ses-obs-count").textContent).toBe("2");
    const first = getElement("obs-first");
    sandbox.liveSessionObservation({ id: "first", sessionId: "s1", type: "read<unsafe>" });
    expect(events.innerHTML).toContain('value="read&lt;unsafe&gt;"');
    expect(events.innerHTML).toContain('id="ses-obs-count">2</span>');
    sandbox.liveSessionObservation({ id: "first", sessionId: "s1", type: "file_read", title: "Updated title" });
    expect(first.outerHTML).toContain("Updated title");
    expect(sessions.inspector.index).toBe(2);
  });

  it.each([
    { reason: "type", type: "edit", importance: 9, section: 1 },
    { reason: "importance", type: "read", importance: 4, section: 2 },
  ])("removes a replaced event outside the $reason filter without losing the cursor", ({ type, importance, section }) => {
    const { sandbox, getElement } = loadViewerSandbox();
    const row = { id: "first", sessionId: "s1", type: "read", importance: 8 };
    const detail = Object.assign(sandbox.newSessionDetail("s1"), {
      loading: false, type: "read", minImp: 7, obs: [row], types: { read: true }, total: 3, nextCursor: "page-2",
    });
    Object.assign(sandbox.state.sessions, { selectedId: "s1", detail });
    sandbox.state.activeTab = "sessions";
    sandbox.selectInspectorTab("sessions", section, false);
    sandbox.renderSessionObs();
    const events = getElement("ses-obs");
    expect(events.innerHTML).toContain('id="obs-first"');
    const requests: string[] = [];
    sandbox.apiGet = (path: string) => requests.push(path);

    sandbox.liveSessionObservation({ ...row, type, importance });
    expect(detail).toMatchObject({ obs: [], total: 2, nextCursor: "page-2", type: "read", minImp: 7 });
    expect(events.innerHTML).not.toContain('id="obs-first"');
    expect(events.innerHTML).toContain('id="ses-obs-count">2</span>');
    expect(events.innerHTML).toContain('data-action="ses-obs-more"');
    expect(events.innerHTML).toContain('value="' + type + '"');
    expect(sandbox.state.sessions.inspector.index).toBe(section);
    expect(requests).toEqual([]);
  });

  it("retries a failed memory lookup only on request and keeps linked lessons available", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    const detail = sandbox.newSessionDetail("s1");
    Object.assign(sandbox.state.sessions, { selectedId: "s1", detail });
    const outputs = getElement("ses-produced");
    const retry = pendingResponse();
    const requests: string[] = [];
    sandbox.apiGet = async (path: string) => {
      requests.push(path);
      return requests.length === 1 ? null : retry.promise;
    };
    await sandbox.loadSessionProduced(detail);
    expect(outputs.innerHTML).toContain('data-action="ses-retry-produced"');
    sandbox.replaceBucket("lesson", [{ id: "l1", sourceIds: ["s1"], content: "Page by cursor" }]);
    sandbox.ensureSessionDetail("s1");
    sandbox.renderSessionProduced();
    expect(outputs.innerHTML).toContain('href="#lessons/l1"');
    expect(outputs.innerHTML).toContain('data-action="ses-retry-produced"');
    expect(requests).toHaveLength(1);

    const button = getElement("retry");
    const pending = sandbox.handleSessionAction("ses-retry-produced", button);
    sandbox.handleSessionAction("ses-retry-produced", button);
    expect(detail.produced).toMatchObject({ loading: true, failed: false });
    expect(outputs.innerHTML).toContain('href="#lessons/l1"');
    expect(outputs.innerHTML).not.toContain('data-action="ses-retry-produced"');
    retry.resolve({ memories: [{ id: "m1", content: "Save the cursor" }] });
    await pending;
    expect(requests).toEqual([requests[0], requests[0]]);
    expect(detail.produced).toMatchObject({ loading: false, failed: false });
    expect(outputs.innerHTML).toContain('href="#lessons/l1"');
    expect(outputs.innerHTML).toContain('href="#memories/m1"');
  });
});

describe("viewer memory creation", () => {
  function openCreator() {
    const viewer = memoryViewer();
    const { sandbox, getElement } = viewer;
    const m = sandbox.state.memories;
    m.projectFilter = '/work/site & "docs"';
    m.typeFilter = "preference";
    m.agentFilter = "another-agent";
    for (const id of ["mem-new", "mem-create-content", "memory-detail"]) {
      getElement(id).focus = () => { sandbox.document.activeElement = getElement(id); };
    }
    sandbox.handleMemoryAction("mem-new", getElement("mem-new"));
    const form = getElement("mem-create-form");
    const text = getElement("mem-create-content");
    const project = getElement("mem-create-project");
    getElement("mem-create-type").value = m.typeFilter;
    project.value = m.projectFilter;
    return { ...viewer, m, text, project, submit: () => form.onsubmit({ preventDefault() {} }) };
  }

  it("saves once with the selected project and reveals the returned memory without waiting for live updates", async () => {
    const { sandbox, getElement, m, text, submit } = openCreator();
    expect(sandbox.document.activeElement).toBe(text);
    const html = getElement("memory-create").innerHTML;
    expect(html).toContain('value="/work/site &amp; &quot;docs&quot;"');
    expect(html).toContain('value="preference" selected');
    const request = pendingResponse();
    const sent: unknown[] = [];
    sandbox.fetch = async (url: string, opts: { method: string; body: string }) => {
      sent.push([url, opts.method, JSON.parse(opts.body)]);
      return request.promise;
    };
    const body = { content: "Use pnpm here.", type: "preference", project: m.projectFilter };
    text.value = "  Use pnpm here.  ";
    m.checked = { stale: true };
    m.searchIds = [];
    const saving = submit();
    await submit();
    sandbox.handleMemoryAction("mem-cancel-new", getElement("mem-create-cancel"));
    expect(m.creating).toBe(true);
    expect(getElement("mem-create-submit").disabled).toBe(true);
    expect(sent).toEqual([["http://localhost:3113/agentmemory/remember", "POST", body]]);
    const memory = { ...body, id: "mem_saved", version: 1 };
    request.resolve({ ok: true, status: 201, json: async () => ({ success: true, memory }) });
    await saving;
    expect(m.selectedId).toBe(memory.id);
    expect(m.checked).toEqual({});
    expect(m.searchIds).toBeNull();
    expect(sandbox.memoryRows()).toEqual([memory]);
    expect(getElement("memory-detail").innerHTML).toContain(body.content);
    expect(getElement("memory-create").innerHTML).toBe("");
    expect(sandbox.document.activeElement).toBe(getElement("memory-detail"));
  });

  it("validates whitespace, omits an empty project and retains the draft through authorization and save errors", async () => {
    const { sandbox, getElement, text, project, submit } = openCreator();
    const error = getElement("mem-create-error");
    const sent: unknown[] = [];
    const replies = [
      { ok: false, status: 401, json: async () => ({}) },
      { ok: false, status: 400, json: async () => ({ error: "Invalid project" }) },
      { ok: true, status: 201, json: async () => ({ success: false, error: "Save rejected" }) },
    ];
    sandbox.fetch = async (_url: string, opts: { body: string }) => {
      sent.push(JSON.parse(opts.body));
      return replies.shift();
    };
    text.value = "   ";
    await submit();
    expect(sent).toHaveLength(0);
    expect(text.getAttribute("aria-invalid")).toBe("true");
    text.value = "Keep this text";
    project.value = "  ";
    await submit();
    expect(sent).toEqual([{ content: text.value, type: "preference" }]);
    expect(error.textContent).toContain("Unlock");
    expect(getElement("viewer-auth").classList.contains("open")).toBe(true);
    sandbox.hideViewerAuthPrompt();
    sandbox.renderMemories();
    await submit();
    expect(error.textContent).toBe("Invalid project");
    await submit();
    expect(error.textContent).toBe("Save rejected");
    expect(text.value).toBe("Keep this text");
    expect(getElement("mem-create-submit").disabled).toBe(false);
    sandbox.handleMemoryAction("mem-cancel-new", getElement("mem-create-cancel"));
    expect(getElement("memory-create").innerHTML).toBe("");
    expect(sandbox.document.activeElement).toBe(getElement("mem-new"));
  });

  it("preserves a newer live revision when the original save response arrives late", async () => {
    const { sandbox, m, text, submit } = openCreator();
    const response = pendingResponse();
    sandbox.api = () => response.promise;
    m.facets = { types: [] };
    const original = { id: "mem_a", type: "preference", content: "Use pnpm", isLatest: true, updatedAt: "2026-12-12T08:00:00Z" };
    text.value = original.content;
    const saving = submit();
    const successor = { ...original, id: "mem_b", parentId: original.id, content: "Use pnpm here" };
    const older = { ...original, isLatest: false, updatedAt: "2026-12-12T08:00:01Z" };
    sandbox.handleLiveEvent("memory.created", { memory: original });
    sandbox.handleLiveEvent("memory.created", { memory: successor });
    sandbox.handleLiveEvent("memory.updated", { memory: older });
    response.resolve({ success: true, memory: original });
    await saving;
    expect(sandbox.memoryRows()).toEqual([successor]);
    expect(sandbox.memoryChain(successor).older).toEqual([older]);
    expect(m.facets.types).toEqual([{ value: "preference", count: 1 }]);
  });

  it("keeps the old version in history without counting a live update twice", async () => {
    const { sandbox, m, text, submit } = openCreator();
    const previous = { id: "mem_old", content: "Use pnpm", type: "fact", isLatest: true };
    const memory = { ...previous, id: "mem_new", content: "Use pnpm here", parentId: previous.id, version: 2 };
    sandbox.replaceBucket("memory", [previous]);
    m.facets = { types: [{ value: "fact", count: 1 }] };
    text.value = memory.content;
    sandbox.api = async () => ({ success: true, memory });
    await submit();
    expect(sandbox.memoryRows()).toEqual([memory]);
    expect(sandbox.memoryChain(memory).older).toEqual([{ ...previous, isLatest: false }]);
    sandbox.handleLiveEvent("memory.created", { memory });
    expect(m.facets.types).toEqual([{ value: "fact", count: 1 }]);
  });
});

describe("viewer collection requests", () => {
  it("clears bulk selection and hides stale rows while a new memory search is running", async () => {
    const { sandbox, getElement } = memoryViewer();
    sandbox.replaceBucket("memory", [{ id: "old", content: "Old memory" }]);
    const m = sandbox.state.memories;
    m.checked.old = true;
    m.selectedId = "old";
    const request = pendingResponse();
    sandbox.apiGet = () => request.promise;
    const pending = sandbox.runMemorySearch("new");

    expect(m.checked).toEqual({});
    expect(m.selectedId).toBeNull();
    expect(getElement("memory-detail").innerHTML).toBe("");
    expect(getElement("memory-list").innerHTML).not.toContain("Old memory");
    request.resolve({ memories: [{ id: "new", content: "New memory" }] });
    await pending;
    m.checked = { old: true, new: true };
    sandbox.renderMemories();
    expect(sandbox.checkedMemoryIds()).toEqual(["new"]);
    expect(getElement("memory-list").innerHTML).toContain("1 selected");
  });

  it("keeps the query and rank order when paging, including after a failed page", async () => {
    const { sandbox, getElement } = memoryViewer();
    const paths: string[] = [];
    sandbox.state.memories.projectFilter = "api";
    const first = { id: "one", content: "Request retry", project: "api" };
    const second = { id: "two", content: "Request logs", project: "api" };
    const pages = [{ memories: [first], total: 2, nextCursor: "a+b" }, null, { memories: [first, second] }];
    sandbox.apiGet = async (path: string) => {
      paths.push(path);
      return pages.shift();
    };
    await sandbox.runMemorySearch("request logs");
    expect(getElement("memory-list").innerHTML).toContain("Showing 1 of 2");
    await sandbox.loadMoreMemories();
    expect(getElement("memory-list").innerHTML).toContain("Retry");
    await sandbox.loadMoreMemories();
    const base = "memories?latest=true&limit=100&project=api&q=request%20logs";
    expect(paths).toEqual([base, base + "&cursor=a%2Bb", base + "&cursor=a%2Bb"]);
    expect(sandbox.state.memories.searchIds).toEqual(["one", "two"]);
    expect(getElement("memory-list").innerHTML).not.toContain("memories-load-more");
  });

  it("ignores a late page and late search after changing the filters", async () => {
    const { sandbox } = memoryViewer();
    const page = pendingResponse();
    const search = pendingResponse();
    const m = sandbox.state.memories;
    m.nextCursor = "base";
    sandbox.apiGet = () => page.promise;
    const oldPage = sandbox.loadMoreMemories();
    sandbox.apiGet = () => search.promise;
    const oldSearch = sandbox.runMemorySearch("old");
    m.projectFilter = "current";
    sandbox.apiGet = async () => ({ memories: [], nextCursor: "current" });
    await sandbox.runMemorySearch("new");

    page.resolve({ memories: [{ id: "stalePage" }], nextCursor: "oldPage" });
    search.resolve({ memories: [{ id: "staleSearch" }], nextCursor: "oldSearch" });
    await Promise.all([oldPage, oldSearch]);
    expect(m.query.nextCursor).toBe("current");
    expect(m.nextCursor).toBe("base");
    expect(m.searchIds).toEqual([]);
    expect(sandbox.store.entities.memory).toEqual({});
  });

  it("distinguishes failed requests from genuine empty results and retries the same query", async () => {
    const { sandbox, getElement } = memoryViewer();
    const list = getElement("memory-list");
    const paths: string[] = [];
    sandbox.apiGet = async (path: string) => {
      paths.push(path);
      return paths.length === 1 ? null : { memories: [] };
    };
    await sandbox.runMemorySearch("cache");
    expect(list.innerHTML).toContain('data-action="mem-retry"');
    expect(list.innerHTML).not.toContain("No memories match");
    await sandbox.handleMemoryAction("mem-retry", getElement("retry"));
    expect(paths).toEqual([expect.stringContaining("q=cache"), paths[0]]);
    expect(list.innerHTML).toContain("No memories match");
  });

  it("can retry a failed session filter without reporting a false empty state", async () => {
    const { sandbox, getElement } = memoryViewer();
    sandbox.store.loaded.session = true;
    sandbox.state.activeTab = "sessions";
    sandbox.state.sessions.filters.project = "tools";
    const paths: string[] = [];
    sandbox.apiGet = async (path: string) => {
      paths.push(path);
      return paths.length === 1 ? null : { sessions: [] };
    };
    await sandbox.applySessionFilters();
    const list = getElement("session-list");
    expect(list.innerHTML).toContain("Retry");
    expect(list.innerHTML).not.toContain("No sessions match");
    await getElement("retry-session-filter").onclick();
    expect(paths).toEqual(["sessions?limit=50&project=tools", "sessions?limit=50&project=tools"]);
    expect(list.innerHTML).toContain("No sessions match");
  });

  it.each(sessionLists)("does not bring back what was forgotten or deleted while it waited for %s", async (_, load) => {
    const { sandbox } = loadViewerSandbox();
    const summary = { title: "Called Ada", createdAt: "2026-12-19T10:00:00Z" };
    const named = (id: string) => ({ id, project: "shop", title: "call Ada", titleAt: "2026-12-19T09:00:00Z", firstPrompt: "call Ada", summary });
    const left = { id: "forgotten", project: "shop", forgottenAt: "2026-12-19T11:00:00Z" };
    const sessions = [named("forgotten"), named("deleted"), named("again"), named("other")];
    sandbox.replaceBucket("session", sessions);
    const shown = () => Object.values<any>(sandbox.store.entities.session).map((row) => [row.id, sandbox.sessionDisplayName(row), sandbox.sessionPreview(row)]);

    const answer = await slowRequest(sandbox, load);
    sandbox.handleLiveEvent("session.updated", { session: left });
    sandbox.handleLiveEvent("session.deleted", { sessionId: "deleted" });
    sandbox.handleLiveEvent("session.deleted", { sessionId: "again" });
    sandbox.handleLiveEvent("session.updated", { session: { id: "again", project: "shop" } });
    // So many other events that the log no longer holds the two above.
    for (let i = 0; i < sandbox.EVENT_LOG_MAX; i++) sandbox.recordEvent("health", {});
    expect(sandbox.eventLog).toHaveLength(sandbox.EVENT_LOG_MAX);
    await answer({ sessions });
    expect(shown().sort()).toEqual([["again", "shop", ""], ["forgotten", "shop", ""], ["other", "Called Ada", "call Ada"]]);

    sandbox.apiGet = async () => ({ sessions: [{ ...left, title: "add tests" }] });
    await load(sandbox);
    expect(shown()).toContainEqual(["forgotten", "add tests", ""]);
    expect(sandbox.store.entities.session.forgotten).not.toHaveProperty("summary");
  });

  it.each(sessionLists)("asks again for %s when the connection was lost in the meantime", async (_, load) => {
    const { sandbox } = loadViewerSandbox();
    const named = { id: "s1", project: "shop", title: "call Ada", titleAt: "2026-12-19T09:00:00Z", firstPrompt: "call Ada" };
    const left = { id: "s1", project: "shop", forgottenAt: "2026-12-19T11:00:00Z" };
    const reconnect = () => {
      sandbox.apiGet = async (path: string) => (path.startsWith("sessions?") ? { sessions: [left] } : null);
      sandbox.fetch = async () => ({ ok: true, body: { getReader: () => ({ read: () => new Promise(() => {}) }) } });
      sandbox.reconnectNow();
      return settled();
    };
    await reconnect();
    const answer = await slowRequest(sandbox, load);
    await reconnect();
    await answer({ sessions: [named] });
    expect(sandbox.store.entities.session).toEqual({ s1: left });
  });

  it("says that a session is gone when it was deleted while or after its link was looked up", async () => {
    const { sandbox, getElement } = loadViewerSandbox();
    sandbox.document.querySelector = () => null;
    sandbox.store.loaded.session = true;
    sandbox.state.activeTab = "sessions";
    const panel = getElement("session-detail");
    const open = (id: string) => slowRequest(sandbox, () => {
      sandbox.state.sessions.selectedId = id;
      sandbox.renderSessions();
      expect(panel.innerHTML).toContain("Loading session");
    });
    const answerFirst = await open("first");
    sandbox.handleLiveEvent("session.deleted", { sessionId: "first" });
    await answerFirst({ sessions: [{ id: "first" }] });
    expect(panel.innerHTML).toContain("Session not found");

    const answerSecond = await open("second");
    await answerSecond({ sessions: [{ id: "second" }] });
    expect(panel.innerHTML).toContain('data-detail-id="second"');
    sandbox.handleLiveEvent("session.deleted", { sessionId: "second" });
    sandbox.apiGet = async () => ({ sessions: [] });
    sandbox.renderSessions();
    await settled();
    expect(panel.innerHTML).toContain("Session not found");
  });

  it.each([["memory", "memories"], ["session", "sessions"]])("retries a failed first %s load", async (kind, tab) => {
    const { sandbox, getElement } = memoryViewer();
    sandbox.openBootGate();
    await Promise.all(Object.values(sandbox.store.loading));
    sandbox.store.loaded[kind] = false;
    sandbox.state.activeTab = tab;
    sandbox.apiGet = async () => null;
    await sandbox.showTab(tab);
    const list = getElement(kind + "-list");
    expect(list.innerHTML).toContain("Could not load " + tab);
    expect(list.innerHTML).not.toContain("skeleton");
    sandbox.apiGet = async () => ({ [tab]: [] });
    await getElement("retry-" + tab).onclick();
    expect(sandbox.store.loaded[kind]).toBe(true);
    expect(list.innerHTML).toContain("No " + tab + " yet");
  });
});
