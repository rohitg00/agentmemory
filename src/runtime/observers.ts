import type { IIIClient, Observed, ObserverHandle } from "iii-sdk";
import { logger } from "../logger.js";

export const OBSERVER_MAX_IN_FLIGHT = 1024;

export interface HttpRoute {
  function_id: string;
  config: {
    api_path: string;
    http_method: string;
    middleware_function_ids?: string[];
  };
}

export interface StateChange<T = unknown> {
  scope: string;
  key: string;
  event_type: string;
  old_value?: T | null;
  new_value?: T | null;
}

function reportRejection(handle: ObserverHandle, label: string): ObserverHandle {
  handle.ready().catch((err: unknown) => {
    logger.error(`iii observer for ${label} was rejected`, {
      code: (err as { code?: string })?.code,
      error: err instanceof Error ? err.message : String(err),
    });
  });
  return handle;
}

export function observeHttpRoute(sdk: IIIClient, route: HttpRoute): ObserverHandle {
  const { api_path, http_method, middleware_function_ids } = route.config;
  const method = http_method.toUpperCase();
  return reportRejection(
    sdk.observe(
      {
        function_id: "http::on-request",
        args: {
          method,
          path: api_path,
          ...(middleware_function_ids?.length ? { middleware_function_ids } : {}),
        },
      },
      route.function_id,
      { id: `agentmemory:route:${method}:${api_path}`, max_in_flight: OBSERVER_MAX_IN_FLIGHT },
    ),
    `${method} ${api_path}`,
  );
}

export function registerStateReaction<T, R>(
  sdk: IIIClient,
  functionId: string,
  scope: string,
  handler: (change: StateChange<T>) => Promise<R>,
): ObserverHandle {
  sdk.registerFunction(functionId, (observed: Observed<StateChange<T>>) =>
    handler(observed.input as StateChange<T>),
  );
  return reportRejection(
    sdk.observe(
      {
        function_id: "state::on-changed",
        filters: { "input.scope": { $eq: scope } },
        capture: ["input"],
      },
      functionId,
      { id: `agentmemory:state:${functionId}`, max_in_flight: OBSERVER_MAX_IN_FLIGHT },
    ),
    `state changes of ${scope} -> ${functionId}`,
  );
}
