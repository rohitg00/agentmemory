import { describe, expect, it, vi } from "vitest";
import { entry } from "../src/mcp/app/results.js";
import { createSelection } from "../src/mcp/app/selection.js";

const original = new Set([entry("Private title", "Memory", { body: "Private body", source: { obsId: "a" } })]);
const replacement = new Set([entry("Another note", "Lesson", { source: { lessonId: "b" } })]);
const current = () => true;

function setup() {
  const updateModelContext = vi.fn(async () => ({}));
  const warn = vi.fn<(retry?: () => Promise<void>) => void>();
  const selection = createSelection({ updateModelContext }, warn);
  return { ...selection, updateModelContext, warn };
}

function pendingAck() {
  let resolve!: () => void;
  const ack = new Promise<void>(done => { resolve = done; });
  return { resolve, update: async () => { await ack; return {}; } };
}

describe("next-turn source selection", () => {
  it("retries a failed withdrawal on later resets without a page, stopping after acknowledgment", async () => {
    const { share, reset, updateModelContext, warn } = setup();
    await share(original, current);
    updateModelContext.mockRejectedValueOnce(new Error("disconnected"));
    await reset();
    expect(warn).toHaveBeenCalledWith(expect.any(Function));
    expect(updateModelContext.mock.calls).toEqual([
      [{ structuredContent: { agentmemorySources: [{ obsId: "a" }] } }], [{}],
    ]);

    const ack = pendingAck();
    updateModelContext.mockImplementationOnce(ack.update);
    const clearing = reset();
    await Promise.resolve();
    expect(updateModelContext).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
    ack.resolve();
    await clearing;
    expect(warn).toHaveBeenLastCalledWith();
    await reset();
    expect(updateModelContext).toHaveBeenCalledTimes(3);
    expect(updateModelContext).toHaveBeenLastCalledWith({});
  });

  it("keeps a manual retry available after another failure and ignores obsolete buttons", async () => {
    const { share, reset, updateModelContext, warn } = setup();
    await share(original, current);
    updateModelContext.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
    await reset();
    const retry = warn.mock.lastCall![0]!;
    await retry();
    const again = warn.mock.lastCall![0]!;
    expect(again).not.toBe(retry);
    await retry();
    expect(updateModelContext).toHaveBeenCalledTimes(3);
    await again();
    expect(updateModelContext).toHaveBeenLastCalledWith({});
    expect(warn).toHaveBeenLastCalledWith();
  });

  it("retains the warning through a failed replacement and protects a fresh selection from a queued retry", async () => {
    const { share, reset, updateModelContext, warn } = setup();
    await share(original, current);
    updateModelContext.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
    await reset();
    const retry = warn.mock.lastCall![0]!;
    await expect(share(replacement, current)).rejects.toThrow("offline");
    expect(warn).toHaveBeenCalledTimes(1);

    const ack = pendingAck();
    updateModelContext.mockImplementationOnce(ack.update);
    const pin = share(replacement, current);
    const stale = retry();
    await Promise.resolve();
    expect(warn).toHaveBeenCalledTimes(1);
    ack.resolve();
    await Promise.all([pin, stale]);
    expect(warn).toHaveBeenLastCalledWith();
    expect(updateModelContext).toHaveBeenCalledTimes(4);
    expect(updateModelContext).toHaveBeenLastCalledWith({ structuredContent: { agentmemorySources: [{ lessonId: "b" }] } });
  });

  it("waits for an in-flight pin before clearing and skips a queued pin from a discarded page", async () => {
    const { share, reset, updateModelContext, warn } = setup();
    const ack = pendingAck();
    updateModelContext.mockImplementationOnce(ack.update);
    let active = true;
    const pin = share(original, () => active);
    await Promise.resolve();
    active = false;
    const clearing = reset();
    const stale = share(replacement, () => active);
    expect(updateModelContext).toHaveBeenCalledTimes(1);
    ack.resolve();
    await Promise.all([pin, clearing, stale]);
    expect(updateModelContext).toHaveBeenCalledTimes(2);
    expect(updateModelContext).toHaveBeenLastCalledWith({});
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not clear host context without an acknowledged selection", async () => {
    const { share, reset, updateModelContext, warn } = setup();
    await reset();
    updateModelContext.mockRejectedValueOnce(new Error("offline"));
    await expect(share(original, current)).rejects.toThrow("offline");
    await reset();
    expect(updateModelContext).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
});
