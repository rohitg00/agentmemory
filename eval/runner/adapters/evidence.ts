import { EvidenceIndex } from "../../../src/state/evidence-index.js";
import { sessionText } from "../input.js";
import type { Adapter } from "../types.js";

export const evidenceAdapter: Adapter<EvidenceIndex> = {
  name: "agentmemory-evidence",
  async init(sessions) {
    // An all-user corpus has no second field. Counting it twice distorts length normalization.
    const mixed = sessions.some(s => s.turns?.some(t => /^(assistant|agent)$/i.test(t.role)));
    return new EvidenceIndex(sessions.map(session => ({
      id: session.id,
      content: sessionText(session),
      userTurns: mixed ? session.turns?.filter(turn => /^(user|human)$/i.test(turn.role)).map(turn => turn.content) : undefined,
    })));
  },
  async query(query, index, k) {
    return index.search(query, k).map(({ id, content, score }) => ({ sessionId: id, content, score }));
  },
};
