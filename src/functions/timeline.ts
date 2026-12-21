import type { IIIClient } from "iii-sdk";
import type {
  CompressedObservation,
  Session,
  TimelineEntry,
} from "../types.js";
import { KV } from "../state/schema.js";
import { memoryAccessOwners, stagingObservation } from "../state/obs-index.js";
import { StateKV } from "../state/kv.js";
import { recordAccessBatch } from "./access-tracker.js";
import { logger } from "../logger.js";
import { withoutObservationSource } from "./observation-source.js";

export function registerTimelineFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::timeline", 
    async (data: {
      anchor: string;
      project?: string;
      before?: number;
      after?: number;
    }) => {
      const before = Math.max(0, Math.floor(data.before ?? 5));
      const after = Math.max(0, Math.floor(data.after ?? 5));

      if (!data.anchor || typeof data.anchor !== "string") {
        return { entries: [], anchor: data.anchor, reason: "invalid_anchor" };
      }

      let anchorTime: number | undefined;
      const isoPattern = /^\d{4}-\d{2}-\d{2}/;
      if (isoPattern.test(data.anchor)) {
        anchorTime = new Date(data.anchor).getTime();
        if (isNaN(anchorTime)) {
          return { entries: [], anchor: data.anchor, reason: "invalid_date" };
        }
      }

      const sessions = await kv.list<Session>(KV.sessions);
      const filtered = data.project
        ? sessions.filter((s) => s.project === data.project)
        : sessions;

      const candidates: Array<CompressedObservation & { sid: string }> = [];
      for (const session of filtered) {
        const observations = await kv.list<CompressedObservation>(
          KV.observations(session.id),
        );
        for (const obs of observations) {
          if (obs.title && obs.timestamp) {
            candidates.push({ ...obs, sid: session.id });
          }
        }
      }

      const owners = await memoryAccessOwners(kv);
      const allObs = candidates.filter(obs => !stagingObservation(kv, obs.id));
      allObs.sort(
        (a, b) =>
          new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
      );

      if (anchorTime === undefined) {
        const lower = data.anchor.toLowerCase();
        for (let i = allObs.length - 1; i >= 0; i--) {
          const obs = allObs[i];
          if (obs.title.toLowerCase().includes(lower) || obs.narrative?.toLowerCase().includes(lower)
            || obs.concepts?.some(c => c.toLowerCase().includes(lower))) {
            anchorTime = new Date(obs.timestamp).getTime();
            break;
          }
        }
        if (anchorTime === undefined) return { entries: [], anchor: data.anchor, reason: "no_match" };
      }
      let anchorIdx = 0;
      let minDist = Infinity;
      for (let i = 0; i < allObs.length; i++) {
        const dist = Math.abs(
          new Date(allObs[i].timestamp).getTime() - anchorTime,
        );
        if (dist < minDist) {
          minDist = dist;
          anchorIdx = i;
        }
      }

      const startIdx = Math.max(0, anchorIdx - before);
      const endIdx = Math.min(allObs.length - 1, anchorIdx + after);
      const entries: TimelineEntry[] = [];

      for (let i = startIdx; i <= endIdx; i++) {
        const obs = allObs[i];
        const { sid, ...observation } = obs;
        entries.push({
          observation: withoutObservationSource(observation),
          sessionId: sid,
          relativePosition: i - anchorIdx,
        });
      }

      void recordAccessBatch(
        kv,
        entries.map((e) => e.observation.id).filter(id => !owners.has(id)),
      );

      logger.info("Timeline retrieved", {
        anchor: data.anchor,
        entries: entries.length,
      });
      return { entries, anchorIndex: anchorIdx - startIdx };
    },
  );
}
