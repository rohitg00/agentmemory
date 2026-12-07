import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";

const viewer = readFileSync("src/viewer/index.html", "utf-8");

function extractFunction(name: string): string {
  const start = viewer.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in viewer`);
  let depth = 0;
  for (let i = viewer.indexOf("{", start); i < viewer.length; i++) {
    if (viewer[i] === "{") depth++;
    if (viewer[i] === "}") {
      depth--;
      if (depth === 0) return viewer.slice(start, i + 1);
    }
  }
  throw new Error(`function ${name} is not balanced`);
}

type Conn = { state: string; nextRetryAt: number; lostAt: number; tokenRejected: boolean };

function liveConnection(status: number, token: string) {
  const calls: string[] = [];
  const conn: Conn = { state: "connecting", nextRetryAt: 0, lostAt: 0, tokenRejected: false };
  const fetch = vi.fn(async () => ({ ok: status === 200, status, body: null }));
  const connectWs = new Function(
    "conn",
    "fetch",
    "calls",
    "token",
    `
    var wsReconnectTimer = null, liveAbortController = null, wsRetries = 2, wsHasConnected = false, wsOpenedAt = null;
    var LIVE_EVENTS_URL = 'http://viewer/agentmemory/viewer/events';
    var console = { warn: function() {} };
    function getViewerToken() { return token; }
    function showViewerAuthPrompt() { calls.push('prompt'); }
    function hideViewerAuthPrompt() { calls.push('hide-prompt'); }
    function setConnection(next) { conn.state = next; calls.push('state:' + next); }
    function updateFooter() { calls.push('footer'); }
    function scheduleReconnect() { calls.push('reconnect'); }
    function setViewerToken(value) { calls.push('set-token:' + value); }
    function resyncAfterConnect() { return Promise.resolve(); }
    async ${extractFunction("connectWs")}
    return { run: connectWs, retries: function() { return wsRetries; } };
    `,
  )(conn, fetch, calls, token) as { run: () => Promise<void>; retries: () => number };
  return { conn, calls, connectWs, fetch };
}

function renderWith(conn: Conn) {
  const els: Record<string, { textContent: string; className: string; hidden: boolean; innerHTML: string; title: string }> = {
    "ws-status": { textContent: "", className: "", hidden: false, innerHTML: "", title: "" },
    "offline-banner": { textContent: "", className: "", hidden: true, innerHTML: "", title: "" },
  };
  const render = new Function(
    "conn",
    "document",
    `
    var store = { snapshotAt: 0, lastHealthAt: 0 };
    var HEALTH_STALE_MS = 90000;
    var GLOSSARY = { live: { text: '' } };
    function esc(s) { return String(s); }
    function cmdBlock(c) { return '<pre>' + c + '</pre>'; }
    ${extractFunction("setWsStatus")}
    ${extractFunction("renderConnection")}
    return renderConnection;
    `,
  )(conn, { getElementById: (id: string) => els[id] ?? null }) as () => void;
  render();
  return els;
}

describe("viewer authorization state (#1926)", () => {
  it("a 401 on the live stream asks for the secret instead of scheduling reconnects", async () => {
    const { conn, calls, connectWs } = liveConnection(401, "");
    await connectWs.run();
    expect(calls).toContain("prompt");
    expect(calls).toContain("state:unauthorized");
    expect(calls).not.toContain("reconnect");
    expect(conn.tokenRejected).toBe(false);
    expect(calls).not.toContain("set-token:");
    expect(conn.nextRetryAt).toBe(0);
    expect(connectWs.retries()).toBe(0);
  });

  it("a 401 with a secret already entered marks that secret as rejected", async () => {
    const { conn, calls, connectWs } = liveConnection(401, "wrong-secret");
    await connectWs.run();
    expect(calls).toContain("state:unauthorized");
    expect(conn.tokenRejected).toBe(true);
    expect(calls).toContain("set-token:");
    expect(calls.lastIndexOf("footer")).toBeGreaterThan(calls.indexOf("set-token:"));
  });

  it("other failures still back off and reconnect", async () => {
    const { calls, connectWs } = liveConnection(502, "");
    await connectWs.run();
    expect(calls).toContain("reconnect");
    expect(calls).not.toContain("state:unauthorized");
    expect(calls).not.toContain("prompt");
  });

  it("the unauthorized state says authorization is required, not that the server is unreachable", () => {
    const els = renderWith({ state: "unauthorized", nextRetryAt: 0, lostAt: 0, tokenRejected: false });
    expect(els["ws-status"].textContent).toBe("secret needed");
    expect(els["ws-status"].className).toBe("ws-status unauthorized");
    expect(els["offline-banner"].hidden).toBe(false);
    expect(els["offline-banner"].innerHTML).toContain("Authorization required.");
    expect(els["offline-banner"].innerHTML).toContain("401 Unauthorized");
    expect(els["offline-banner"].innerHTML).not.toMatch(/unreachable|reconnect/i);
    expect(els["offline-banner"].innerHTML).not.toContain("was rejected");
  });

  it("names a rejected secret", () => {
    const els = renderWith({ state: "unauthorized", nextRetryAt: 0, lostAt: 0, tokenRejected: true });
    expect(els["offline-banner"].innerHTML).toContain("The secret entered in this tab was rejected.");
  });

  it("the offline state is unchanged", () => {
    const els = renderWith({ state: "offline", nextRetryAt: Date.now() + 5000, lostAt: 0, tokenRejected: false });
    expect(els["ws-status"].textContent).toMatch(/^offline · retry \d+s$/);
    expect(els["offline-banner"].innerHTML).toContain("agentmemory is unreachable.");
  });

  it("saving a secret reconnects the live stream", () => {
    const handler = viewer.slice(viewer.indexOf("if (action === 'save-viewer-token')"));
    const body = handler.slice(0, handler.indexOf("return;"));
    expect(body).toMatch(/setViewerToken\(token, /);
    expect(body).toMatch(/reconnectNow\(\);/);
  });

  it("the health page explains the locked state", () => {
    expect(extractFunction("healthStaleHtml")).toMatch(/conn\.state === 'unauthorized'[\s\S]{0,200}Locked: live updates need AGENTMEMORY_SECRET\./);
  });
});

describe("viewer dashboard before the first snapshot", () => {
  function dashboardHtml(state: string) {
    let html = "";
    const render = new Function(
      "conn",
      "setHtml",
      `
      var store = { snapshot: null };
      function setViewHtml(el, h) { setHtml(h); }
      function skeleton() { return '<skeleton/>'; }
      var document = { getElementById: function() { return {}; } };
      ${extractFunction("renderDashboard")}
      return renderDashboard;
      `,
    )({ state }, (h: string) => { html = h; }) as () => void;
    render();
    return html;
  }

  it("says it is waiting for the secret instead of connecting", () => {
    const html = dashboardHtml("unauthorized");
    expect(html).toContain("Waiting for AGENTMEMORY_SECRET");
    expect(html).not.toContain("Connecting to agentmemory");
  });

  it("keeps the connecting placeholder otherwise", () => {
    expect(dashboardHtml("connecting")).toContain("Connecting to agentmemory");
  });

  it("re-renders the dashboard placeholder when the connection state changes before any data", () => {
    expect(extractFunction("setConnection")).toMatch(/else if \(state\.activeTab === 'dashboard'\) \{\s*renderTab\('dashboard'\);/);
  });
});

describe("viewer secret storage", () => {
  function storage() {
    const data = new Map<string, string>();
    return {
      data,
      getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    };
  }

  function tokenStore() {
    const session = storage();
    const local = storage();
    const api = new Function(
      "sessionStorage",
      "localStorage",
      `
      var VIEWER_TOKEN_STORAGE_KEY = 'agentmemory-viewer-token';
      ${extractFunction("getViewerToken")}
      ${extractFunction("hasRememberedViewerToken")}
      ${extractFunction("setViewerToken")}
      return { get: getViewerToken, remembered: hasRememberedViewerToken, set: setViewerToken };
      `,
    )(session, local) as { get: () => string; remembered: () => boolean; set: (t: string, r?: boolean) => void };
    return { session, local, ...api };
  }

  it("keeps the secret for the tab only unless remember is ticked", () => {
    const s = tokenStore();
    s.set("tab-secret", false);
    expect(s.session.data.get("agentmemory-viewer-token")).toBe("tab-secret");
    expect(s.local.data.size).toBe(0);
    expect(s.remembered()).toBe(false);
  });

  it("remembers the secret on the device when asked and reads it in a new tab", () => {
    const s = tokenStore();
    s.set("device-secret", true);
    expect(s.local.data.get("agentmemory-viewer-token")).toBe("device-secret");
    expect(s.remembered()).toBe(true);
    s.session.data.clear();
    expect(s.get()).toBe("device-secret");
  });

  it("saving without remember drops a previously remembered secret", () => {
    const s = tokenStore();
    s.set("old", true);
    s.set("new", false);
    expect(s.local.data.size).toBe(0);
    expect(s.get()).toBe("new");
  });

  it("forgetting clears both the tab and the device", () => {
    const s = tokenStore();
    s.set("device-secret", true);
    s.set("");
    expect(s.session.data.size).toBe(0);
    expect(s.local.data.size).toBe(0);
    expect(s.get()).toBe("");
  });

  it("the remember box is offered and unchecked by default", () => {
    expect(extractFunction("showViewerAuthPrompt")).toMatch(/<input id="viewer-auth-remember" type="checkbox" \/> Remember on this device/);
  });

  it("saving passes the remember choice and the footer can forget the secret", () => {
    const save = viewer.slice(viewer.indexOf("if (action === 'save-viewer-token')"));
    expect(save.slice(0, save.indexOf("return;"))).toMatch(/setViewerToken\(token, !!\(rememberInput && rememberInput\.checked\)\);/);
    const forget = viewer.slice(viewer.indexOf("if (action === 'forget-viewer-token')"));
    const body = forget.slice(0, forget.indexOf("return;"));
    expect(body).toMatch(/setViewerToken\(''\);/);
    expect(body).toMatch(/reconnectNow\(\);/);
    expect(extractFunction("updateFooter")).toMatch(/forget\.hidden = !hasRememberedViewerToken\(\);/);
    expect(viewer).toMatch(/<span id="footer-forget-secret" hidden>/);
  });
});
