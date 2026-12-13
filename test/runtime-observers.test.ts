import { afterEach, describe, expect, it, vi } from "vitest";
import { observeHttpRoute, registerStateReaction, OBSERVER_MAX_IN_FLIGHT } from "../src/runtime/observers.js";
import { logger } from "../src/logger.js";
import { observedStateChange, recordObservers, type RecordedObserver } from "./helpers/mocks.js";

function recordingSdk() {
  const observers: RecordedObserver[] = [];
  const functions = new Map<string, (payload: unknown) => unknown>();
  const sdk = {
    observers,
    functions,
    registerFunction: (id: string, handler: (payload: unknown) => unknown) => functions.set(id, handler),
    observe: recordObservers(observers),
  };
  return sdk;
}

afterEach(() => vi.restoreAllMocks());

describe("observeHttpRoute", () => {
  it("binds a route as an http::on-request observer with a stable id", () => {
    const sdk = recordingSdk();
    observeHttpRoute(sdk as never, {
      function_id: "api::remember",
      config: { api_path: "/agentmemory/remember", http_method: "post", middleware_function_ids: ["middleware::api-auth"] },
    });
    expect(sdk.observers).toEqual([{
      source: {
        function_id: "http::on-request",
        args: { method: "POST", path: "/agentmemory/remember", middleware_function_ids: ["middleware::api-auth"] },
      },
      target: "api::remember",
      options: { id: "agentmemory:route:POST:/agentmemory/remember", max_in_flight: OBSERVER_MAX_IN_FLIGHT },
    }]);
  });

  it("sends only the args the http worker accepts", () => {
    const sdk = recordingSdk();
    observeHttpRoute(sdk as never, { function_id: "mcp::http", config: { api_path: "/agentmemory/mcp", http_method: "GET", middleware_function_ids: [] } });
    expect(sdk.observers[0]!.source.args).toEqual({ method: "GET", path: "/agentmemory/mcp" });
  });

  it("logs a rejected route instead of leaving an unhandled rejection", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    const rejection = Object.assign(new Error("route taken"), { code: "HTTP_ROUTE_CONFLICT" });
    const sdk = { observe: () => ({ ready: () => Promise.reject(rejection) }) };
    observeHttpRoute(sdk as never, { function_id: "api::health", config: { api_path: "/agentmemory/health", http_method: "GET" } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(error).toHaveBeenCalledWith("iii observer for GET /agentmemory/health was rejected", {
      code: "HTTP_ROUTE_CONFLICT",
      error: "route taken",
    });
  });
});

describe("registerStateReaction", () => {
  it("observes one scope, captures only the input, and hands the handler the state change", async () => {
    const sdk = recordingSdk();
    const handler = vi.fn(async (change: { key: string }) => ({ key: change.key }));
    registerStateReaction(sdk as never, "event::memory::changed", "mem:memories", handler);
    expect(sdk.observers).toEqual([{
      source: { function_id: "state::on-changed", filters: { "input.scope": { $eq: "mem:memories" } }, capture: ["input"] },
      target: "event::memory::changed",
      options: { id: "agentmemory:state:event::memory::changed", max_in_flight: OBSERVER_MAX_IN_FLIGHT },
    }]);
    const change = { scope: "mem:memories", key: "m1", event_type: "state:created", old_value: null, new_value: { id: "m1" } };
    await expect(sdk.functions.get("event::memory::changed")!(observedStateChange(change))).resolves.toEqual({ key: "m1" });
    expect(handler).toHaveBeenCalledWith(change);
  });
});
