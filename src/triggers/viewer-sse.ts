import { http } from "@iii-dev/helpers/http";
import type { IIIClient } from "iii-sdk";
import { liveEvents, type LiveEventWriter } from "../viewer/live-events.js";
import { observeHttpRoute } from "../runtime/observers.js";

const streamViewerEvents = http(async (_req, res) => {
  await res.status(200);
  await res.headers({
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.stream.write(": connected\n\n");
  liveEvents.subscribe(res.stream as LiveEventWriter);
});

export function registerViewerSse(sdk: IIIClient): void {
  sdk.registerFunction("api::viewer-events", async (req: Parameters<typeof streamViewerEvents>[0]) => {
    req.response.keepOpen();
    try {
      return await streamViewerEvents(req);
    } catch (error) {
      await req.response.abort(error instanceof Error ? error : String(error)).catch(() => {});
      throw error;
    }
  });
  observeHttpRoute(sdk, {
    function_id: "api::viewer-events",
    config: {
      api_path: "/agentmemory/viewer/events",
      http_method: "GET",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });
}
