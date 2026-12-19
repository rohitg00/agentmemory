import { describe, expect, it } from "vitest";
import { parseConversation } from "../src/cli/import-conversations.js";

const decision = "Limit a failed request to three attempts.";
const other = "Unselected text";
const user = { role: "user", content: decision };
const assistant = { role: "assistant", content: other };
const jsonl = (...entries: unknown[]) => entries.map(row => JSON.stringify(row)).join("\r\n") + "\r\n";

describe("conversation imports", () => {
  it("reads Claude Code user turns without harness notices, compacted history, tools or subagents", () => {
    const input = jsonl(
      { type: "user", message: { role: "user", content: [
        { type: "text", text: decision }, { type: "image", data: other },
        { type: "tool_result", content: other }, { type: "text", text: "<system-reminder>" + other },
      ] } },
      { type: "assistant", message: assistant },
      { type: "user", message: { content: "<task-notification>" + other } },
      ...["isCompactSummary", "isSidechain", "isMeta"].map(flag =>
        ({ type: "user", [flag]: true, message: { content: other } })),
    );
    expect(parseConversation("claude-code", input)).toEqual([decision]);
  });

  it("takes only the user event from a Codex rollout and respects rollbacks", () => {
    const event = (message: string) => ({ type: "event_msg", payload: { type: "user_message", message } });
    const input = jsonl(
      { type: "session_meta", payload: { instructions: other } },
      { type: "response_item", payload: { type: "message", role: "user", content: other } },
      event("# Files mentioned by the user:\n" + other + "\n## My request:\n" + decision), event(other),
      { type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } },
      event("# AGENTS.md instructions for /tmp"), event("<environment_context>" + other),
      { type: "response_item", payload: { type: "function_call_output", output: other } },
    );
    expect(parseConversation("codex", input)).toEqual([decision]);
    expect(parseConversation("codex", jsonl({ type: "session_meta", payload: { source: { subagent: {} } } }, event(other)))).toEqual([]);
  });

  it("reads older Codex input text without injected context or reasoning", () => {
    const input = jsonl({ type: "response_item", payload: { type: "message", role: "user", content: [
      { type: "input_text", text: "<INSTRUCTIONS>" + other },
      { type: "reasoning", text: other }, { type: "input_text", text: decision },
    ] } });
    expect(parseConversation("codex", input)).toEqual([decision]);
  });

  it("uses Copilot display text and excludes agent-authored, background and continuation events", () => {
    const input = jsonl(
      { type: "user.message", data: { content: decision, transformedContent: other, attachments: [other] } },
      { type: "assistant.message", data: { content: other } },
      ...[{ agentAuthored: true }, { isAutopilotContinuation: true }, { source: "skill-search" }].map(data =>
        ({ type: "user.message", data: { content: other, ...data } })),
    );
    expect(parseConversation("copilot", input)).toEqual([decision]);
  });

  it("keeps only explicitly wrapped prompts from Cursor and Antigravity metadata", () => {
    const cursor = (content: string) => ({ role: "user", message: { content } });
    expect(parseConversation("cursor", jsonl(
      cursor("<timestamp>Sunday</timestamp>\n<user_query>" + decision + "</user_query>\n" + other),
      cursor("<private><user_query>" + other + "</user_query></private>"),
    ))).toEqual([decision]);
    expect(parseConversation("antigravity", jsonl(
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>" + decision + "</USER_REQUEST>" + other },
      { type: "USER_INPUT", source: "SYSTEM", content: other },
    ))).toEqual([decision]);
  });

  it.each(["pi", "openclaw"])("reads the active %s branch and ignores altered turns and internal messages", source => {
    const input = jsonl(
      { type: "session", id: "session" },
      { id: "a", parentId: null, type: "message", message: user },
      { id: "b", parentId: "a", type: "message", message: { role: "user", content: other } },
      { id: "c", parentId: "a", type: "message", message: { role: "user", content: other } },
      { id: "d", parentId: "c", type: "context_edit", targetId: "c", replacement: null },
      { id: "e", parentId: "d", type: "message", message: { role: "user", content: other, provenance: { kind: "internal_system" } } },
      { id: "f", parentId: "e", type: "message", message: assistant },
    );
    expect(parseConversation(source, input)).toEqual([decision]);
  });

  it("reads Gemini display text and filters hooks, function results and thought parts", () => {
    const messages = [
      { type: "user", content: other, displayContent: [{ text: decision }] },
      { type: "user", content: [{ thought: true, text: other }, { functionResponse: { output: other } }] },
      { type: "user", content: "<hook_context>" + other },
      { type: "gemini", content: other },
    ];
    expect(parseConversation("gemini", JSON.stringify({ messages }))).toEqual([decision]);
    expect(parseConversation("gemini", JSON.stringify({ kind: "subagent", messages }))).toEqual([]);
  });

  it("does not restore deleted, modified or rewound Gemini turns", () => {
    const input = jsonl(
      { sessionId: "session", projectHash: "project" },
      { id: "prior", type: "user", content: other },
      { $set: { messages: [{ id: "a", type: "user", content: decision }] } },
      ...["b", "c", "d", "e"].map(id => ({ id, type: "user", content: other })),
      { $patch: { updates: [{ id: "b", content: other }], removeIds: ["c"] } },
      { $rewindTo: "d" },
    );
    expect(parseConversation("gemini", input)).toEqual([decision]);
  });

  it("rewinds to a patched Gemini turn without restoring original or patched text", () => {
    const input = jsonl(
      { id: "a", type: "user", content: decision },
      { id: "b", type: "user", content: other },
      { id: "c", type: "user", content: "Later prompt" },
      { $patch: { id: "b", content: "Augmented prompt" } },
    );
    expect(parseConversation("gemini", input)).toEqual([decision, "Later prompt"]);
    expect(parseConversation("gemini", input + jsonl({ $rewindTo: "b" }))).toEqual([decision]);
    expect(() => parseConversation("gemini", input + jsonl({ $rewindTo: "unknown" }))).toThrow();
  });

  it("excludes OpenCode synthetic and ignored text, files and tool calls", () => {
    const input = JSON.stringify({ messages: [
      { info: { role: "user" }, parts: [
        { type: "text", text: decision }, { type: "file", text: other }, { type: "tool", text: other },
        { type: "text", synthetic: true, text: other }, { type: "text", ignored: true, text: other },
      ] },
      { info: { role: "assistant" }, parts: [{ type: "text", text: other }] },
    ] });
    expect(parseConversation("opencode", input)).toEqual([decision]);
  });

  it("reads Continue user messages without editor context, and Cline tasks and feedback without responses", () => {
    expect(parseConversation("continue", JSON.stringify({ history: [
      { message: user, contextItems: [other] }, { message: assistant },
    ] }))).toEqual([decision]);
    expect(parseConversation("cline", JSON.stringify([
      { type: "say", say: "text", text: decision }, { type: "say", say: "text", text: other },
      { type: "ask", ask: "followup", text: other }, { type: "say", say: "user_feedback", text: "Keep this." },
    ]))).toEqual([decision, "Keep this."]);
  });

  it("takes human messages only from extracted Claude conversations", () => {
    const input = JSON.stringify([{ chat_messages: [
      { sender: "human", text: decision, files: [other], attachments: [other] },
      { sender: "assistant", text: other },
      { sender: "human", content: [{ type: "text", text: "Keep this." }] },
    ] }]);
    expect(parseConversation("claude", input)).toEqual([decision, "Keep this."]);
  });

  it("follows the selected ChatGPT branch and drops hidden context and attachments", () => {
    const message = (value: string) => ({ author: { role: "user" },
      content: { content_type: "multimodal_text", parts: [value, { asset_pointer: other }] } });
    const input = JSON.stringify([{ current_node: "last", mapping: {
      root: { parent: null, message: null },
      initial: { parent: "root", message: message(decision) },
      unused: { parent: "initial", message: message(other) },
      hidden: { parent: "initial", message: { ...message(other), metadata: { is_visually_hidden_from_conversation: true } } },
      privateNode: { parent: "hidden", metadata: { isPrivate: true }, message: message(other) },
      deletedNode: { parent: "privateNode", is_deleted: true, message: message(other) },
      last: { parent: "deletedNode", message: message("Keep this.") },
    } }]);
    expect(parseConversation("chatgpt", input)).toEqual([decision, "Keep this."]);
  });

  it("honors privacy, deletion and visibility on messages, their metadata and nested text", () => {
    const flags = [{ isPrivate: true }, { is_private: true }, { private: true }, { isDeleted: true },
      { privacy: "private" }, { privacy: { isSensitive: true } }, { sensitive: true }, { is_sensitive: true },
      { visibility: "restricted" }, { status: "RESTRICTED" }, { isRestricted: true },
      { deleted_at: "2026-01-01" }, { visibility: "PRIVATE" }, { status: "deleted" }, { isVisible: false }];
    const hiddenTurns = flags.flatMap(flag => [
      { ...user, ...flag, content: other },
      { ...user, metadata: flag, content: other },
      { ...user, content: [{ type: "text", text: other, metadata: flag }] },
    ]);
    const visible = { ...user, metadata: { isPrivate: false, visibility: "public" } };
    expect(parseConversation("messages", JSON.stringify([assistant, ...hiddenTurns, visible]))).toEqual([decision]);
    expect(parseConversation("continue", JSON.stringify({ history: [
      { message: { ...user, metadata: { isPrivate: true } } },
      { message: user, metadata: { visibility: "hidden" } },
    ] }))).toEqual([]);
    expect(parseConversation("messages", JSON.stringify({ messages: [user], metadata: { isDeleted: true } }))).toEqual([]);
  });

  it("keeps user text with an empty tool list and skips actual tool traffic", () => {
    expect(parseConversation("messages", jsonl(
      { ...user, tool_calls: [] },
      { ...user, tool_calls: [{ id: "call" }] },
      { ...user, tool_call_id: "call", tool_calls: [] },
      { ...user, private: true, tool_calls: [] },
    ))).toEqual([decision]);
  });

  it("keeps quoted instructions in questions and excludes harness instructions", () => {
    const question = "Is this valid XML?\n<instructions>Use one retry</instructions>";
    expect(parseConversation("messages", jsonl(
      { role: "user", content: question },
      { role: "user", content: "<INSTRUCTIONS>" + other },
      { role: "user", content: "# AGENTS.md instructions\n<instructions>" + other },
      { role: "user", content: question, isMeta: true },
    ))).toEqual([question]);
  });

  it("keeps quoted tags in generic questions without importing actual notices or injected context", () => {
    const question = "Can this notification be parsed?\n<task-notification>Ready</task-notification>";
    const example = "Does this tag need an end?\n<system-reminder>Check</system-reminder>";
    expect(parseConversation("messages", jsonl(
      { role: "user", content: question },
      { role: "user", content: [{ type: "text", text: example }] },
      { role: "user", content: "<task-notification>" + other },
      { role: "user", content: "  <system-reminder>" + other },
      { role: "user", content: question, hidden: true },
    ))).toEqual([question, example]);
    expect(parseConversation("claude-code", jsonl({ type: "user", message: { content: example } }))).toEqual([]);
  });

  it("accepts message arrays, envelopes and JSONL, treating all turns as plain input", () => {
    const rows = [user, assistant, { role: "user", content: other, private: true }, { role: "tool", content: other },
      { role: "user", content: [{ type: "text", text: "<private>" }, { type: "text", text: other + "</private>" }] }];
    for (const input of [JSON.stringify(rows), JSON.stringify({ messages: rows }), jsonl(...rows)]) {
      expect(parseConversation("messages", input)).toEqual([decision, "<private>\n" + other + "</private>"]);
    }
  });

  it.each([
    ["chatgpt", JSON.stringify({ current_node: "a", mapping: { a: { parent: "a" } } })],
    ["chatgpt", JSON.stringify({ current_node: "constructor", mapping: {} })],
    ["messages", jsonl(user, { role: "user", content: { canary: "invalid" } })],
    ["codex", jsonl({ type: "event_msg", payload: { type: "user_message", message: decision } }) + "{canary"],
    ["claude", JSON.stringify([{ chat_messages: [null] }])],
    ["opencode", JSON.stringify({ messages: [{ info: { role: "user" } }] })],
    ["cline", JSON.stringify([{ text: "canary" }])],
  ])("rejects malformed %s before returning partial input and omits data from errors", (source, input) => {
    expect(() => parseConversation(source, input)).toThrow(/^Invalid (conversation export|JSON)/);
  });
});
