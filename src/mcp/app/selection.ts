import type { App } from "@modelcontextprotocol/ext-apps";
import type { Entry } from "./results.js";

type Retry = () => Promise<void>;

export function createSelection(app: Pick<App, "updateModelContext">, warn: (retry?: Retry) => void) {
  let queue = Promise.resolve();
  let hasContext = false;
  let retry: Retry | undefined;

  function enqueue(action: () => Promise<void>) {
    const write = queue.then(action);
    queue = write.catch(() => {});
    return write;
  }

  function dismissWarning() {
    if (!retry) return;
    retry = undefined;
    warn();
  }

  function share(entries: ReadonlySet<Entry>, isCurrent: () => boolean) {
    const sources = [...entries].flatMap(entry => entry.source ?? []);
    return enqueue(async () => {
      if (!isCurrent()) return;
      await app.updateModelContext(sources.length ? { structuredContent: { agentmemorySources: sources } } : {});
      hasContext = sources.length > 0;
      if (!hasContext || isCurrent()) dismissWarning();
    });
  }

  function withdraw(attempt?: Retry) {
    return enqueue(async () => {
      // A queued retry must not clear a replacement acknowledged ahead of it.
      if (!hasContext || (attempt && attempt !== retry)) return;
      try {
        await app.updateModelContext({});
      } catch {
        const again: Retry = () => withdraw(again);
        retry = again;
        warn(again);
        return;
      }
      hasContext = false;
      dismissWarning();
    });
  }

  return { share, reset: () => withdraw() };
}
