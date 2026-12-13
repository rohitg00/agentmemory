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

function liveConnection(status: number, token: string, remaining = "", savedMeanwhile = "") {
  const calls: string[] = [];
  const conn: Conn = { state: "connecting", nextRetryAt: 0, lostAt: 0, tokenRejected: false };
  const stored = { token };
  const fetch = vi.fn(async () => {
    if (savedMeanwhile) stored.token = savedMeanwhile;
    return { ok: status === 200, status, body: null };
  });
  const connectWs = new Function(
    "conn",
    "fetch",
    "calls",
    "stored",
    "remaining",
    `
    var wsReconnectTimer = null, liveAbortController = null, wsRetries = 2, wsHasConnected = false, wsOpenedAt = null;
    var LIVE_EVENTS_URL = 'http://viewer/agentmemory/viewer/events';
    var console = { warn: function() {} };
    function getViewerToken() { return stored.token; }
    function showViewerAuthPrompt() { calls.push('prompt'); }
    function hideViewerAuthPrompt() { calls.push('hide-prompt'); }
    function setConnection(next) { conn.state = next; calls.push('state:' + next); }
    function updateFooter() { calls.push('footer'); }
    function scheduleReconnect() { calls.push('reconnect'); }
    function clearRejectedViewerToken(value) { calls.push('clear:' + value); return remaining; }
    function setTimeout(fn, ms) { calls.push('retry-now:' + ms); return 1; }
    function resyncAfterConnect() { return Promise.resolve(); }
    async ${extractFunction("connectWs")}
    return { run: connectWs, retries: function() { return wsRetries; } };
    `,
  )(conn, fetch, calls, stored, remaining) as { run: () => Promise<void>; retries: () => number };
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
    expect(calls.some((c) => c.startsWith("clear:"))).toBe(false);
    expect(conn.nextRetryAt).toBe(0);
    expect(connectWs.retries()).toBe(0);
  });

  it("a 401 with a secret already entered marks that secret as rejected", async () => {
    const { conn, calls, connectWs } = liveConnection(401, "wrong-secret");
    await connectWs.run();
    expect(calls).toContain("state:unauthorized");
    expect(conn.tokenRejected).toBe(true);
    expect(calls).toContain("clear:wrong-secret");
    expect(calls.lastIndexOf("footer")).toBeGreaterThan(calls.indexOf("clear:wrong-secret"));
  });

  it("a rejected stale secret falls back to another saved secret instead of locking", async () => {
    const { conn, calls, connectWs } = liveConnection(401, "old-secret", "new-secret");
    await connectWs.run();
    expect(calls).toContain("clear:old-secret");
    expect(calls).toContain("retry-now:0");
    expect(calls).not.toContain("state:unauthorized");
    expect(calls).not.toContain("reconnect");
    expect(conn.tokenRejected).toBe(false);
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

  it("saving a secret unlocks through the shared unlock path", () => {
    const handler = viewer.slice(viewer.indexOf("if (action === 'save-viewer-token')"));
    const body = handler.slice(0, handler.indexOf("return;"));
    expect(body).toMatch(/setViewerToken\(token, /);
    expect(body).toMatch(/unlockWithStoredSecret\(\);/);
  });

  it("unlocking clears the old 401, reconnects and schedules the REST fallback", () => {
    const calls: string[] = [];
    const conn = { state: "unauthorized", tokenRejected: true };
    new Function(
      "conn",
      "calls",
      `
      function setConnection(next) { conn.state = next; calls.push('state:' + next); }
      function reconnectNow() { calls.push('reconnect'); }
      function scheduleUnlockSnapshot() { calls.push('fallback:' + conn.state); }
      ${extractFunction("unlockWithStoredSecret")}
      return unlockWithStoredSecret;
      `,
    )(conn, calls)();
    expect(conn.tokenRejected).toBe(false);
    expect(calls).toEqual(["state:connecting", "reconnect", "fallback:connecting"]);
  });

  it("a secret saved elsewhere while a secret-less request was pending is used after its 401", async () => {
    const { conn, calls, connectWs } = liveConnection(401, "", "", "saved-in-other-tab");
    await connectWs.run();
    expect(calls).toContain("retry-now:0");
    expect(calls).not.toContain("state:unauthorized");
    expect(conn.tokenRejected).toBe(false);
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
    expect(extractFunction("setConnection")).toMatch(/else if \(state\.activeTab === 'dashboard' \|\| state\.activeTab === 'health'\) \{\s*renderTab\(state\.activeTab\);/);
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
      ${extractFunction("clearRejectedViewerToken")}
      return { get: getViewerToken, remembered: hasRememberedViewerToken, set: setViewerToken, clearRejected: clearRejectedViewerToken };
      `,
    )(session, local) as {
      get: () => string;
      remembered: () => boolean;
      set: (t: string, r?: boolean) => void;
      clearRejected: (t: string) => string;
    };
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
    expect(s.session.data.size).toBe(0);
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

  it("a rejected secret clears only its own copy and hands back any other saved secret", () => {
    const s = tokenStore();
    s.set("new-remembered", true);
    s.session.data.set("agentmemory-viewer-token", "old-tab");
    expect(s.get()).toBe("old-tab");
    expect(s.clearRejected("old-tab")).toBe("new-remembered");
    expect(s.local.data.get("agentmemory-viewer-token")).toBe("new-remembered");
    expect(s.clearRejected("new-remembered")).toBe("");
    expect(s.local.data.size).toBe(0);
  });

  it("stores the secret per API base, so a ?port= link cannot receive it", () => {
    expect(viewer).toMatch(/var VIEWER_TOKEN_STORAGE_KEY = 'agentmemory-viewer-token:' \+ REST;/);
    expect(viewer.indexOf("var VIEWER_TOKEN_STORAGE_KEY")).toBeGreaterThan(viewer.indexOf("var LIVE_EVENTS_URL = REST"));
  });

  it("other tabs follow a forget or a new remembered secret", () => {
    const at = viewer.indexOf("window.addEventListener('storage'");
    expect(at).toBeGreaterThan(0);
    const body = viewer.slice(at, viewer.indexOf("});", at));
    expect(body).toMatch(/e\.key !== VIEWER_TOKEN_STORAGE_KEY/);
    expect(body).toMatch(/if \(e\.newValue\) \{\s*if \(conn\.state !== 'live'\) unlockWithStoredSecret\(\);\s*\} else if \(!getViewerToken\(\)\) \{\s*reconnectNow\(\);/);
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

describe("viewer health page before the first snapshot", () => {
  function healthHtml(state: string) {
    let html = "";
    const render = new Function(
      "conn",
      "setHtml",
      `
      var store = { snapshot: null, lastHealthAt: 0 };
      var HEALTH_STALE_MS = 90000;
      function setViewHtml(el, h) { setHtml(h); }
      function skeleton() { return '<skeleton/>'; }
      function esc(s) { return String(s); }
      function cmdBlock(c) { return c; }
      var document = { getElementById: function() { return {}; } };
      ${extractFunction("healthStaleHtml")}
      ${extractFunction("renderHealth")}
      return renderHealth;
      `,
    )({ state, lostAt: 0 }, (h: string) => { html = h; }) as () => void;
    render();
    return html;
  }

  it("shows the locked notice instead of a skeleton", () => {
    const html = healthHtml("unauthorized");
    expect(html).toContain("Locked: live updates need AGENTMEMORY_SECRET.");
    expect(html).not.toContain("<skeleton/>");
  });

  it("keeps the skeleton while connecting", () => {
    expect(healthHtml("connecting")).toBe("<skeleton/>");
  });

  it("re-renders the health tab too when the connection state changes before any data", () => {
    expect(extractFunction("setConnection")).toMatch(/state\.activeTab === 'dashboard' \|\| state\.activeTab === 'health'\) \{\s*renderTab\(state\.activeTab\);/);
  });
});

describe("viewer unlock without a working live stream", () => {
  function unlockSnapshot(state: string, snapshot: unknown) {
    const calls: string[] = [];
    let pending: (() => void) | null = null;
    const schedule = new Function(
      "conn",
      "store",
      "calls",
      "defer",
      `
      function setTimeout(fn) { defer(fn); return 1; }
      function clearTimeout() {}
      function resyncAfterConnect(first) { calls.push('resync:' + first); }
      var unlockSnapshotTimer = null;
      ${extractFunction("scheduleUnlockSnapshot")}
      return scheduleUnlockSnapshot;
      `,
    )({ state }, { snapshot }, calls, (fn: () => void) => { pending = fn; }) as () => void;
    schedule();
    pending?.();
    return calls;
  }

  it("loads the snapshot over REST when the stream is still failing after unlock", () => {
    expect(unlockSnapshot("reconnecting", null)).toEqual(["resync:true"]);
    expect(unlockSnapshot("offline", { counts: {} })).toEqual(["resync:false"]);
    expect(unlockSnapshot("connecting", null)).toEqual(["resync:true"]);
  });

  it("skips the REST load when the stream connected or the secret was rejected", () => {
    expect(unlockSnapshot("live", null)).toEqual([]);
    expect(unlockSnapshot("unauthorized", null)).toEqual([]);
  });

  it("unlocking schedules that fallback", () => {
    const save = viewer.slice(viewer.indexOf("if (action === 'save-viewer-token')"));
    expect(save.slice(0, save.indexOf("return;"))).toMatch(/unlockWithStoredSecret\(\);/);
    expect(extractFunction("unlockWithStoredSecret")).toMatch(/scheduleUnlockSnapshot\(\);/);
  });
});

describe("viewer health verdict while locked", () => {
  it("marks an earlier report as last known and labels it locked", () => {
    const verdict = new Function(
      "conn",
      `
      var store = { lastHealthAt: Date.now() };
      var state = { health: { error: '', checking: false } };
      var HEALTH_STALE_MS = 90000;
      function esc(s) { return String(s); }
      function relTime() { return 'just now'; }
      function help() { return ''; }
      function healthStaleHtml() { return ''; }
      function cmdBlock() { return ''; }
      function copyBtn() { return ''; }
      function customPort() { return false; }
      function agentUrl() { return ''; }
      function apiBase() { return ''; }
      var REST = 'http://viewer';
      ${extractFunction("healthVerdictHtml")}
      return healthVerdictHtml;
      `,
    )({ state: "unauthorized" }) as (r: unknown) => string;
    const html = verdict({ status: "ok", headline: "Every check passed.", checkedAt: new Date().toISOString(), problems: [] });
    expect(html).toContain(">locked<");
    expect(html).toContain("Last known state: Every check passed.");
    expect(html).not.toContain(">offline<");
  });
});
