import { describe, expect, it } from "vitest";
import { parseRecords } from "../src/cli/import-records.js";

const json = (data: unknown) => parseRecords("json", JSON.stringify(data));
const canary = "excluded-record-canary";

describe("portable memory exports", () => {
  it("reads common collections without flattening arbitrary metadata or source identifiers", () => {
    const memory = { id: canary, title: canary, memory: "Use a bounded queue.", metadata: { text: canary } };
    expect(json({ ...memory, entity_type: "user", data: [canary] })).toEqual([memory.memory]);
    expect(json({ page_content: "Current", data: [] })).toEqual(["Current"]);
    expect(json({ page_content: "Current", data: [canary] })).toEqual(["Current"]);
    expect(json({ page_content: "Current", private: true, data: [canary] })).toEqual([]);
    expect(json({ results: [memory], next: canary })).toEqual([memory.memory]);
    expect(json({ data: { memories: [memory] } })).toEqual([memory.memory]);
    expect(json({ documents: ["One", { page_content: "Two" }, { document: "Three" }] })).toEqual(["One", "Two", "Three"]);
    expect(json({ blocks: [
      { label: "human", value: "Prefers short logs." }, { label: "api_key", value: canary }, { label: "persona", value: canary },
    ] })).toEqual(["Prefers short logs."]);
    expect(json({ profile: { static: ["A"], dynamic: [{ memory: "B" }] } })).toEqual(["A", "B"]);
    expect(json({ edges: [{ fact: "Current", invalid_at: null }, { fact: "Old", expired_at: "2024-02-01" }] })).toEqual(["Current"]);
    expect(json([{ content: "Note", summary: canary }, { summary: "Summary" }])).toEqual(["Note", "Summary"]);
  });

  it("retains only the current memory content from a native export", () => {
    const backup = {
      version: "0.9.0", sessions: [{ prompt: canary }], summaries: [{ text: canary }],
      memories: [
        { id: canary, title: canary, isLatest: true, content: "Current" },
        { isLatest: false, content: canary },
        { isLatest: true, forgetAfter: "2099-01-01", content: canary },
      ],
    };
    expect(parseRecords("agentmemory", JSON.stringify(backup))).toEqual(["Current"]);
    expect(parseRecords("agentmemory", JSON.stringify({ ...backup, memories: [] }))).toEqual([]);
    for (const invalid of [{ memories: [] }, { version: 1 }, { ...backup, memories: ["a"] }, { ...backup, memories: [{ content: "a" }] }]) {
      expect(() => parseRecords("agentmemory", JSON.stringify(invalid))).toThrow();
    }
  });

  it("reads line records and graph observations with an entity name, leaving out relations", () => {
    const entity = { type: "entity", name: "Payments", entityType: "project", observations: ["Uses a queue.", "Retries once."] };
    const rows = [entity, { type: "relation", from: canary, to: canary, relationType: canary }, { memory: "More" }];
    expect(parseRecords("jsonl", rows.map(row => JSON.stringify(row)).join("\r\n\n"))).toEqual([
      "Payments: Uses a queue.", "Payments: Retries once.", "More",
    ]);
    expect(json({ entities: [entity], relations: [canary] })).toEqual(["Payments: Uses a queue.", "Payments: Retries once."]);
    expect(() => json({ ...entity, observations: [canary, 1] })).toThrow();
  });

  it("filters graph labels and observations separately before joining them", () => {
    const hidden = "<private>" + canary + "</private>";
    const rows = [
      { type: "entity", name: canary, observations: [hidden] },
      { type: "entity", name: hidden, observations: [canary] },
      { type: "entity", name: "Guest", observations: [canary], metadata: { isPrivate: true } },
      { type: "entity", name: "Orders", observations: [hidden, "Retry " + hidden + " once."] },
    ];
    expect(parseRecords("jsonl", rows.map(row => JSON.stringify(row)).join("\n"))).toEqual(["Orders: Retry [REDACTED] once."]);
  });

  it("leaves out private, historical and time-limited records even when text fields are present", () => {
    const rejected = [
      { deleted: true }, { deleted_at: "2025-01-01" }, { archived: true }, { isForgotten: true }, { status: "expired" },
      { isLatest: false }, { invalid_at: "2025-01-01" }, { expiresAt: "2099-01-01" }, { event: "DELETE" },
      { visibility: "restricted" }, { metadata: { visibility: "restricted" } },
      { privacy: "private" }, { privacy: { isSensitive: true } }, { visible: false }, { isVisible: false },
      { metadata: { privacy: { isSensitive: true } } }, { meta: { isPrivate: true } },
      { metadata: { expiration_date: "2099-02-18" } }, { visibility: "private" }, { metadata: { is_private: true } }, { is_active: 0 }, { is_deleted: "TRUE" },
    ];
    expect(json([...rejected.map(row => ({ ...row, memory: canary })), { memory: "Kept", is_private: false }])).toEqual(["Kept"]);
    expect(json({ private: true, results: [canary] })).toEqual([]);
  });

  it("never treats chat turns or tool output as memory records", () => {
    const events = [
      { role: "user" }, { author: { role: "assistant" } }, { sender: "assistant" }, { type: "tool_result" },
      { tool_calls: [{}] }, { action: "run" }, { prompt: canary }, { message: { role: "assistant" } },
      { type: "session" }, { type: "system" }, { metadata: { role: "assistant" } },
    ];
    expect(json(events.map(event => ({ ...event, text: canary })))).toEqual([]);
    expect(json({ role: "tool", data: [canary] })).toEqual([]);
  });

  it("reads escaped quotes, embedded commas, multiline CSV and lifecycle columns", () => {
    const input = 'ID, Memory ,is_latest,deleted\r\n1,"Use ""slow, safe""\r\nretries",true,0\r\n' +
      '2,old,false,0\r\n\r\n3,deleted,1,YES\n4,Kept,1,';
    expect(parseRecords("csv", input)).toEqual(['Use "slow, safe"\r\nretries', "Kept"]);
    expect(parseRecords("csv", 'text,metadata\nexcluded,"{""private"":true}"\nkept,')).toEqual(["kept"]);
    expect(parseRecords("csv", 'role,text\nassistant,excluded\n,"ok"')).toEqual(["ok"]);
  });

  it("chooses the first populated column before filtering private text", () => {
    const hidden = "<private>hidden</private>";
    const input = `memory,text,summary\n,One,ignored\n"  ",,Two\n${hidden},${canary},\n,,`;
    expect(parseRecords("csv", input)).toEqual(["One", "Two", hidden, ""]);
    expect(json([{ memory: " ", content: "Three" }, { memory: hidden, text: canary }])).toEqual(["Three", hidden]);
    expect(() => json({ memory: {}, text: canary })).toThrow("Invalid memory record");
  });

  it("rejects malformed or mismatched exports before returning records, without echoing input", () => {
    for (const [format, input] of [
      ["csv", "id,content\n1,ok\n2"], ["csv", 'text\n"unclosed'], ["csv", 'text\na"b'], ["csv", 'text\n"ok"x'],
      ["csv", "text,TEXT\none,two"], ["csv", "id,key\n1,key"], ["json", '[{"memory":"ok"},{}]'],
      ["json", '{"text":{"content":"placeholder"}}'], ["json", '[{"apiKey":"placeholder"}]'],
      ["json", '[{"memory":"placeholder","is_latest":false,"isLatest":true}]'], ["jsonl", '"ok"\nplaceholder'],
    ]) {
      expect(() => parseRecords(format, input.replace("placeholder", canary))).toThrow(/^(?!.*excluded-record-canary).+$/);
    }
  });
});
