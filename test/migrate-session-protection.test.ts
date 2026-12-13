import { expect, it, vi } from "vitest";
import { KV } from "../src/state/schema.js";
import { registerMigrateFunction } from "../src/functions/migrate.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

vi.mock("../src/functions/path-guard.js", () => ({
  confinePath: async () => ({ ok: true, path: import.meta.filename }),
}));
vi.mock("better-sqlite3", () => ({
  default: () => ({
    prepare: (query: string) => ({
      all: () => ["pending", "bound", "ordinary", "complete"].map(session_id => ({
        session_id, id: query.includes("observations") ? "obs_" + session_id : session_id,
      })),
    }),
    close() {},
  }),
}));

it("keeps pending forgets and existing Codex bindings out of all SQLite migration passes", async () => {
  const kv = mockKV();
  const sdk = mockSdk();
  registerMigrateFunction(sdk as never, kv as never);
  await kv.set(KV.captureSessionForgets, "pending", { pending: true });
  await kv.set(KV.captureSessionForgets, "complete", { pending: false });
  const header = { id: "bound", project: "original", codexNativeCapture: { version: 1 } };
  await kv.set(KV.sessions, "bound", header);
  expect(await sdk.trigger("mem::migrate", { dbPath: "fixture.sqlite" })).toMatchObject({
    success: true, sessionCount: 2, obsCount: 2, summaryCount: 2, excludedSessions: 2,
  });
  expect(await kv.get(KV.sessions, "pending")).toBeNull();
  expect(await kv.get(KV.sessions, "bound")).toEqual(header);
  for (const id of ["pending", "bound"]) {
    expect(await kv.list(KV.observations(id))).toEqual([]);
    expect(await kv.get(KV.summaries, id)).toBeNull();
  }
  for (const id of ["ordinary", "complete"]) {
    expect(await kv.get(KV.sessions, id)).toMatchObject({ id });
    expect(await kv.list(KV.observations(id))).toHaveLength(1);
    expect(await kv.get(KV.summaries, id)).toMatchObject({ sessionId: id });
  }
});
