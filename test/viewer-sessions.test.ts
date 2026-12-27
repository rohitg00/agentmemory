import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const viewer = readFileSync("src/viewer/index.html", "utf-8");

function source(name: string): string {
  const start = viewer.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in the viewer`);
  const from = viewer.endsWith("async ", start) ? start - "async ".length : start;
  return viewer.slice(from, viewer.indexOf("\n    }\n", start) + 6);
}

function load<T extends Record<string, unknown>>(names: string[], globals: Record<string, unknown> = {}): T {
  const body = `${names.map(source).join("\n")}\nreturn { ${names.join(", ")} };`;
  return new Function(...Object.keys(globals), body)(...Object.values(globals)) as T;
}

type Row = Record<string, unknown>;
const NAMES = [
  "truncate", "sessionId", "shortSessionId", "summaryText", "stripPastedBanner", "sessionPreview", "currentSummary", "sessionTitle", "sessionProject",
  "sessionDisplayName", "sessionFullName", "sessionSubtitle", "sessionWentQuiet", "sessionRunning", "sessionStatusBadge", "isEmptySession",
  "promptDetailHtml",
];
const fns = load<Record<string, (s: Row) => unknown>>(NAMES, { esc: String, timeAgo: () => "5d ago" });
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

describe("session names in the viewer", () => {
  it("uses the same order as the server for rows that arrive live", () => {
    const row = { project: "/src/shop", title: "fix the cart", titleAt: ago(1), firstPrompt: "status?", fallbackTitle: "Edited cart.ts" };
    expect(fns.sessionTitle(row)).toBe("fix the cart");
    expect(fns.sessionTitle({ ...row, summary: { title: "Cart fixed" } })).toBe("Cart fixed");
    expect(fns.sessionTitle({ ...row, titleAt: undefined, summary: { title: "Cart fixed" } })).toBe("fix the cart");
    expect(fns.sessionTitle({ ...row, title: undefined })).toBe("Edited cart.ts");
    const summary = { title: "Cart fixed", createdAt: ago(10) };
    expect(fns.sessionTitle({ ...row, summary, forgottenAt: ago(5) })).toBe("fix the cart");
    expect(fns.sessionTitle({ ...row, summary, forgottenAt: ago(15) })).toBe("Cart fixed");
    const onlyPromptGone = { id: "s1", project: "shop", summary };
    expect(fns.sessionSubtitle({ ...onlyPromptGone, forgottenAt: ago(5) })).toBe("");
    expect(fns.sessionPreview({ ...onlyPromptGone, forgottenAt: ago(15) })).toBe("Cart fixed");
    expect(fns.sessionFullName(row)).toBe("fix the cart · shop");
    expect(fns.sessionFullName({ id: "s1", project: "shop", firstPrompt: "status?" })).toBe("shop");
  });

  it("shows the prompt under the name only when it adds something", () => {
    expect(fns.sessionSubtitle({ title: "Edited cart.ts", firstPrompt: "status?" })).toBe("status?");
    expect(fns.sessionSubtitle({ title: "fix the cart total in the shop…", firstPrompt: "fix the cart total in the shop and add tax" })).toBe("");
    expect(fns.sessionSubtitle({ project: "shop", firstPrompt: "status?" })).toBe("status?");
    expect(fns.sessionSubtitle({ project: "shop" })).toBe("");
    const inPanel = (session: Row) => String((fns.promptDetailHtml as (s: Row, className: string) => unknown)(session, "ses-prompt"));
    expect(inPanel({ title: "fix the cart", firstPrompt: "fix the\n cart" })).toBe("");
    expect(inPanel({ title: "fix the cart", firstPrompt: "fix the cart and add tax" })).toContain("and add tax");
    expect(inPanel({ title: "fix the cart", firstPrompt: "[Image #1] fix the cart" })).toMatch(/^<details.*\[Image #1\] fix the cart/);
  });

  it("hides runs that recorded nothing, but not one that may still be running", () => {
    expect(fns.isEmptySession({ status: "completed", startedAt: ago(1) })).toBe(true);
    expect(fns.isEmptySession({ status: "active", startedAt: ago(1) })).toBe(false);
    expect(fns.isEmptySession({ status: "active", startedAt: ago(90) })).toBe(true);
    expect(fns.isEmptySession({ status: "completed", startedAt: ago(1), observationCount: 2 })).toBe(false);
    expect(fns.isEmptySession({ status: "completed", startedAt: ago(1), firstPrompt: "hi" })).toBe(false);
  });

  it("calls a session without an end idle after an hour", () => {
    expect(fns.sessionStatusBadge({ status: "active", startedAt: ago(600), updatedAt: ago(5) })).toContain(">active<");
    expect(fns.sessionStatusBadge({ status: "active", startedAt: ago(600), updatedAt: ago(120) })).toMatch(/last event arrived 5d ago.*>idle</);
    expect(fns.sessionStatusBadge({ status: "completed", startedAt: ago(600) })).toContain(">completed<");
  });
});

describe("function metrics in the viewer", () => {
  it("marks a function red for recent failures, not for old ones", () => {
    const { functionTableHtml } = load<{ functionTableHtml: (list: Row[]) => string }>(["recentFailures", "functionTableHtml"], {
      esc: String,
      help: () => "",
      fmtNum: String,
      relTime: (at: string) => `at ${at}`,
    });
    const row = { functionId: "mem::summarize", totalCalls: 74, failureCount: 54, avgLatencyMs: 29003 };
    expect(functionTableHtml([row])).toContain("no recent calls");
    expect(functionTableHtml([row])).toContain("not recorded");
    expect(functionTableHtml([row])).not.toContain("--red");
    expect(functionTableHtml([{ ...row, recent: "1111111111", lastCallAt: "now" }])).not.toContain("--red");
    expect(functionTableHtml([{ ...row, recent: "1111111111", lastCallAt: "now" }])).toContain("at now");
    expect(functionTableHtml([{ ...row, recent: "1111100000" }])).toMatch(/--red.*5 of the last 10/);
    expect(functionTableHtml([{ ...row, recent: "0000000000", offWithoutLlm: true }])).not.toContain("--red");
  });
});

describe("the graph in the viewer", () => {
  const nodeMap = Object.fromEntries(
    ["/a/web/index.html", "/a/docs/index.html", "/a/web/cart.ts"].map((name) => [name, { id: name, name, type: "file" }]),
  );
  const state = { graph: { rev: 1, nodeMap, hidden: {}, showUnlinked: false, selectedId: "" } };
  const graph = load<Record<string, (n: Row, max?: number) => unknown>>(["truncate", "graphNodeList", "graphFileNameCounts", "graphNodeLabel", "graphTypeVisible", "graphNodeVisible", "graphNodeDrawn"], {
    state,
    graphDegree: (id: string) => id === "/a/web/cart.ts" ? 1 : 0,
  });

  it("adds the folder to a file name that several files share", () => {
    expect(Object.values(nodeMap).map((n) => graph.graphNodeLabel(n))).toEqual(["web/index.html", "docs/index.html", "cart.ts"]);
  });

  it("draws a node without relations only when asked, or when it is selected", () => {
    const visible = () => Object.values(nodeMap).filter((n) => graph.graphNodeDrawn(n)).length;
    expect(visible()).toBe(1);
    state.graph.selectedId = "/a/web/index.html";
    expect(visible()).toBe(2);
    state.graph.showUnlinked = true;
    expect(visible()).toBe(3);
  });
});

describe("ending a session from the viewer", () => {
  function setup(response: Row | null = { success: true, ended: true }) {
    const session = {
      tagged: { id: "tagged", status: "active", project: "shop", agentId: "dsh" },
      untagged: { id: "untagged", status: "active", project: "shop" },
    };
    const sessions = { selectedId: "tagged", notice: null as Row | null };
    const curl: unknown[] = [];
    const post: unknown[] = [];
    const { openEndSessionModal, endSession } = load<Record<string, (id: string) => unknown>>(
      ["endSessionBody", "openEndSessionModal", "endSession"], {
        store: { entities: { session }, provider: "noop" }, state: { sessions },
        openModal: () => {}, closeModal: () => {}, renderSessionHead: () => {},
        esc: String, shortId: String, sessionDisplayName: () => "",
        curlPost: (_path: string, body: unknown) => { curl.push(body); return ""; },
        apiPost: (_path: string, body: unknown) => { post.push(body); return response; },
      });
    return { session, sessions, curl, post, openEndSessionModal, endSession };
  }

  it("names the selected session's owner in the request and the terminal command", async () => {
    const { sessions, curl, post, openEndSessionModal, endSession } = setup();
    for (const id of ["tagged", "untagged"]) {
      sessions.selectedId = id;
      openEndSessionModal(id);
      await endSession(id);
      expect(sessions.notice).toMatchObject({ id, html: expect.stringContaining("Session ended") });
    }
    const owners = [{ sessionId: "tagged", project: "shop", agentId: "dsh" }, { sessionId: "untagged", project: "shop" }];
    expect(curl).toEqual(owners);
    expect(post).toEqual(owners);
  });

  it.each(["agentId", "project", "status", "selectedId"] as const)("does not end the session if %s changes before confirmation", async (field) => {
    const { session, sessions, post, openEndSessionModal, endSession } = setup();
    openEndSessionModal("tagged");
    if (field === "selectedId") sessions.selectedId = "untagged";
    else session.tagged[field] = field === "status" ? "completed" : "other";
    await endSession("tagged");
    expect(post).toEqual([]);
  });

  it.each([null, { success: true, ended: false, reason: "not_found" }])("reports failure when the server does not end the session (%j)", async (response) => {
    const { sessions, post, openEndSessionModal, endSession } = setup(response);
    openEndSessionModal("tagged");
    await endSession("tagged");
    expect(post).toHaveLength(1);
    expect(sessions.notice).toMatchObject({ id: "tagged", err: true });
  });
});
