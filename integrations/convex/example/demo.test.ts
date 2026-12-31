import { fakeAgentMemory, register } from "@agentmemory/convex/test";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { internal } from "./convex/_generated/api.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("the example delivers a memory and recalls the original passage", async () => {
  vi.useFakeTimers();
  const server = fakeAgentMemory();
  vi.stubGlobal("fetch", server.fetch);
  vi.stubEnv("AGENTMEMORY_URL", server.url);
  vi.stubEnv("AGENTMEMORY_WORKSPACE_TOKEN", server.token);
  const t = convexTest({ modules: import.meta.glob("./convex/**/*.*s") });
  register(t);

  const namespace = "demo";
  const session = "thread_7";
  const content = "Prefers short meetings before 10am";
  const query = "When do I prefer meetings?";
  const documentId = await t.mutation(internal.example.remember, { namespace, session, content });
  const [queued] = await t.query(internal.example.list, { namespace });
  expect(queued).toMatchObject({ documentId, status: "pending", messages: [{ content }] });
  expect(server.requests).toHaveLength(0);

  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const [delivered] = await t.query(internal.example.list, { namespace });
  expect(delivered).toMatchObject({ documentId, status: "saved", remoteId: expect.stringMatching(/\S/) });
  expect(server.stored(namespace)).toMatchObject([{ id: delivered.remoteId, session, messages: [{ content }] }]);

  const { results } = await t.action(internal.example.recall, { namespace, query });
  expect(results).toMatchObject([{ documentId, sourceId: delivered.remoteId, session, message: 0, content }]);
  const [passage] = results;
  console.log([
    "Local demo with convex-test and an in-memory AgentMemory server",
    `Remember   ${queued.messages[0].content}`,
    `Delivery   ${queued.status} -> ${delivered.status}`,
    `Recall     ${query}`,
    `Passage    ${passage.content}`,
    `Source     ${passage.sourceId} (session ${passage.session}, message ${passage.message})`,
  ].join("\n"));
});
