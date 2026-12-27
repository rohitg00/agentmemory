import { writeFileSync } from "node:fs";

// Keep the request pending without opening a socket or waiting on wall time.
const deadlines = new WeakMap();
const timeout = AbortSignal.timeout;
AbortSignal.timeout = (ms) => {
  const signal = timeout(ms);
  deadlines.set(signal, ms);
  return signal;
};
const later = globalThis.setTimeout;
const timers = new Map();
globalThis.setTimeout = (fn, ms, ...args) => {
  const timer = later(fn, ms, ...args);
  timers.set(timer, ms);
  return timer;
};
const requests = [];
globalThis.fetch = async (url, init) => {
  requests.push({
    path: new URL(url).pathname,
    authenticated: new Headers(init.headers).get("authorization") === `Bearer ${process.env.AGENTMEMORY_SECRET}`,
    deadline: deadlines.get(init.signal),
    method: init.method,
    body: init.body ? JSON.parse(init.body) : undefined,
    redirect: init.redirect,
  });
  if (process.env.TEST_FETCH === "offline") throw new TypeError("offline fixture");
  return new Promise(() => {});
};
process.on("exit", () => {
  const caps = [...timers].filter(([timer]) => !timer.hasRef()).map(([, ms]) => ms);
  writeFileSync(process.env.RESULT_FILE, JSON.stringify({ requests, caps }));
});
