import type { CompressedObservation, Session } from "../types.js";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";

const SESSION_BATCH_SIZE = 10;

// Maintenance scans tolerate unreadable sessions and consume each batch before fetching more.
export async function* scanSessionObservations(
  kv: StateKV,
  sessions: readonly Session[],
): AsyncGenerator<{ sessionId: string; observations: CompressedObservation[] }> {
  for (let i = 0; i < sessions.length; i += SESSION_BATCH_SIZE) {
    const batch = sessions.slice(i, i + SESSION_BATCH_SIZE);
    const rows = await Promise.all(
      batch.map(async ({ id }) => ({
        sessionId: id,
        observations: await kv.list<CompressedObservation>(KV.observations(id)).catch(() => []),
      })),
    );
    yield* rows;
  }
}
