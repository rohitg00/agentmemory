import { describe, it, expect } from "vitest";
import { deriveEventId, isValidEventId, legacyPromptEventId, stableStringify } from "../src/capture/event-id.js";

describe("capture event id derivation", () => {
  const content = { tool_name: "Bash", tool_input: { command: "npm test" }, tool_output: "12 passed" };

  it("uses the host id when the payload carries one, whatever the content", () => {
    const a = deriveEventId("post_tool_use", "s1", { tool_use_id: "toolu_01" }, content);
    const b = deriveEventId("post_tool_use", "s1", { tool_use_id: "toolu_01" }, { ...content, tool_output: "changed" });
    expect(a).toBe(b);
    expect(a.startsWith("evh_")).toBe(true);
    expect(isValidEventId(a)).toBe(true);
  });

  it("keeps two host events with identical content apart", () => {
    const a = deriveEventId("post_tool_use", "s1", { tool_use_id: "toolu_01" }, content);
    const b = deriveEventId("post_tool_use", "s1", { tool_use_id: "toolu_02" }, content);
    expect(a).not.toBe(b);
  });

  it("hashes session, hook type and content when there is no host id", () => {
    const a = deriveEventId("post_tool_use", "s1", {}, content);
    expect(a.startsWith("evc_")).toBe(true);
    expect(deriveEventId("post_tool_use", "s1", {}, { ...content })).toBe(a);
    expect(deriveEventId("post_tool_use", "s2", {}, content)).not.toBe(a);
    expect(deriveEventId("post_tool_failure", "s1", {}, content)).not.toBe(a);
    expect(deriveEventId("post_tool_use", "s1", {}, { ...content, tool_output: "13 passed" })).not.toBe(a);
  });

  it("separates identical content by the host timestamp when present", () => {
    const a = deriveEventId("prompt_submit", "s1", { timestamp: "2026-10-01T10:00:00Z" }, { prompt: "continue" });
    const b = deriveEventId("prompt_submit", "s1", { timestamp: "2026-10-01T10:05:00Z" }, { prompt: "continue" });
    expect(a).not.toBe(b);
  });

  it("does not depend on object key order", () => {
    expect(stableStringify({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe(
      stableStringify({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }),
    );
    expect(deriveEventId("post_tool_use", "s1", {}, { tool_input: { a: 1, b: 2 } })).toBe(
      deriveEventId("post_tool_use", "s1", {}, { tool_input: { b: 2, a: 1 } }),
    );
  });

  describe("prompt submissions that carry a host prompt id", () => {
    const pid = { prompt_id: "11111111-2222-4333-8444-555555555555" };

    it("keeps two different messages under one prompt id apart", () => {
      const a = deriveEventId("prompt_submit", "s1", { ...pid, prompt: "Refactor the parser module." }, { prompt: "Refactor the parser module." });
      const b = deriveEventId("prompt_submit", "s1", { ...pid, prompt: "Also keep the public API unchanged." }, { prompt: "Also keep the public API unchanged." });
      expect(a).not.toBe(b);
      expect(isValidEventId(a)).toBe(true);
      expect(isValidEventId(b)).toBe(true);
    });

    it("gives a redelivery of the same message the same id", () => {
      const a = deriveEventId("prompt_submit", "s1", { ...pid, prompt: "Refactor the parser module." }, { prompt: "Refactor the parser module." });
      const b = deriveEventId("prompt_submit", "s1", { ...pid, prompt: "Refactor the parser module.", timestamp: "later" }, { prompt: "other" });
      const c = deriveEventId("prompt_submit", "s1", { ...pid, prompt: "  Refactor the parser\nmodule.\n" }, {});
      expect(b).toBe(a);
      expect(c).toBe(a);
    });

    it("separates the same message under another prompt id or session", () => {
      const host = { ...pid, prompt: "continue" };
      const a = deriveEventId("prompt_submit", "s1", host, {});
      expect(deriveEventId("prompt_submit", "s1", { ...host, prompt_id: "other-prompt-0001" }, {})).not.toBe(a);
      expect(deriveEventId("prompt_submit", "s2", host, {})).not.toBe(a);
    });

    it("treats the promptId and userPrompt aliases like prompt_id and prompt", () => {
      expect(deriveEventId("prompt_submit", "s1", { promptId: pid.prompt_id, userPrompt: "continue" }, {})).toBe(
        deriveEventId("prompt_submit", "s1", { ...pid, prompt: "continue" }, {}),
      );
    });

    it("prefers a per-event host id over the prompt id", () => {
      const withPrompt = deriveEventId("prompt_submit", "s1", { ...pid, message_id: "msg_01", prompt: "a" }, {});
      expect(withPrompt).toBe(deriveEventId("prompt_submit", "s1", { message_id: "msg_01", prompt: "b" }, {}));
      expect(withPrompt.startsWith("evh_")).toBe(true);
    });

    it("reproduces the id that earlier releases derived from the prompt id alone", () => {
      expect(legacyPromptEventId("synthetic-session-1", "11111111-2222-4333-8444-555555555555")).toBe(
        "evh_aee54487992b297066e65b0ffd8b7c8b",
      );
    });

    it("leaves other hook types keyed on the prompt id", () => {
      const a = deriveEventId("stop", "s1", { ...pid, prompt: "a" }, { response: "x" });
      expect(deriveEventId("stop", "s1", { ...pid, prompt: "b" }, { response: "y" })).toBe(a);
      expect(a.startsWith("evh_")).toBe(true);
    });
  });

  it("validates event ids", () => {
    expect(isValidEventId("evh_0123456789abcdef")).toBe(true);
    expect(isValidEventId("short")).toBe(false);
    expect(isValidEventId("has space in it")).toBe(false);
    expect(isValidEventId(42)).toBe(false);
    expect(isValidEventId("x".repeat(129))).toBe(false);
  });
});
