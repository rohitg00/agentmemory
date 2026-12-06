import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { registerViewerSse } from "../src/triggers/viewer-sse.js";
import { emitLiveEvent, getLiveEventsStats } from "../src/viewer/live-events.js";
import { recordObservers, type RecordedObserver } from "./helpers/mocks.js";

const viewerSource = readFileSync("src/viewer/index.html", "utf8");
function extractFunction(name: string): string {
  const start = viewerSource.indexOf(`function ${name}(`);
  let depth = 0;
  for (let i = viewerSource.indexOf("{", start); i < viewerSource.length; i++) {
    if (viewerSource[i] === "{") depth++;
    if (viewerSource[i] === "}" && --depth === 0) return viewerSource.slice(start, i + 1);
  }
  throw new Error(`unbalanced ${name}`);
}

describe("viewer SSE endpoint", () => {
  it("observes the authenticated GET route and keeps the event stream open after the handler returns", async () => {
    const functions = new Map<string, (req: any) => Promise<any>>();
    const observers: RecordedObserver[] = [];
    const sdk = { registerFunction: (id: string, fn: any) => functions.set(id, fn), observe: recordObservers(observers) };
    registerViewerSse(sdk as never);
    expect(observers).toContainEqual(expect.objectContaining({
      source: { function_id: "http::on-request", args: { method: "GET", path: "/agentmemory/viewer/events", middleware_function_ids: ["middleware::api-auth"] } },
      target: "api::viewer-events",
    }));
    const parts: string[] = [];
    const sent: any[] = [];
    const body = new PassThrough();
    body.on("data", (chunk) => parts.push(String(chunk)));
    const response = {
      keepOpen: vi.fn(function (this: unknown) { return this; }),
      send: async (message: unknown) => { sent.push(message); },
      write: async () => {},
      close: async () => {},
      toWritable: () => body,
    };
    const handler = functions.get("api::viewer-events")!;
    await handler({ headers: {}, path_params: {}, query_params: {}, body: null, method: "GET", request_body: {}, response } as any);
    expect(response.keepOpen).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([
      { type: "set_status", status_code: 200 },
      { type: "set_headers", headers: expect.objectContaining({ "content-type": "text/event-stream", "cache-control": "no-cache" }) },
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(parts).toEqual([": connected\n\n"]);
    expect(getLiveEventsStats().subscribers).toBe(1);
    emitLiveEvent({ id: "e1", type: "memory.created", data: {} });
    await new Promise((resolve) => setImmediate(resolve));
    expect(parts[1]).toContain("event: memory.created");
    body.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    expect(getLiveEventsStats().subscribers).toBe(0);
  });

  it("aborts the kept-open response when the stream setup fails", async () => {
    const functions = new Map<string, (req: any) => Promise<any>>();
    const sdk = { registerFunction: (id: string, fn: any) => functions.set(id, fn), observe: recordObservers([]) };
    registerViewerSse(sdk as never);
    const failure = new Error("reader left");
    const response = {
      keepOpen: vi.fn(function (this: unknown) { return this; }),
      send: async () => { throw failure; },
      abort: vi.fn(async () => {}),
      toWritable: () => new PassThrough(),
    };
    const subscribers = getLiveEventsStats().subscribers;
    await expect(functions.get("api::viewer-events")!({ headers: {}, response } as any)).rejects.toThrow("reader left");
    expect(response.abort).toHaveBeenCalledWith(failure);
    expect(getLiveEventsStats().subscribers).toBe(subscribers);
  });

  it("contains a parser that joins fragmented SSE frames and uses bearer auth", () => {
    const html = readFileSync("src/viewer/index.html", "utf8");
    expect(html).toContain("function consumeSseChunk(buffer, chunk)");
    const consume = new Function(`${extractFunction("parseSseFrame")}\n${extractFunction("consumeSseChunk")}\nreturn consumeSseChunk;`)();
    let result = consume("", "id: e1\nevent: memory.created\ndata: {\"id\":\"e1\",\"type\":\"memory.created\",\"data\":{}");
    expect(result.frames).toEqual([]);
    result = consume(result.buffer, "}\n\n");
    expect(result.frames).toEqual([{ id: "e1", type: "memory.created", data: { id: "e1", type: "memory.created", data: {} } }]);
    expect(html).toContain("headers.Authorization = 'Bearer ' + viewerToken");
    expect(html).toContain("function loadRecentObservations()");
    expect(html).not.toMatch(/new WebSocket|wsPort|III_STREAM_PORT|stream\/mem-live/);
  });
});
