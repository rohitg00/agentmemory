// Optional outbound transport for the native workers. Only this process receives the remote credential.
import { pathToFileURL } from "node:url";
import { registerWorker } from "iii-sdk";

const maxBytes = 1_048_576;
const collections = ["memories", "actions"];
const cursorPattern = /^[A-Za-z0-9_-]{1,4096}$/;

function validatePage(data, scopes, project) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  return Object.keys(data).every(key => scopes.includes(key)
    && Array.isArray(data[key])
    && data[key].every(row => row?.project === project && !Object.hasOwn(row, "agentId")));
}

async function readResponse(response) {
  if (!response.ok || !response.body) throw new Error("peer unavailable");
  const buffers = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error("response too large");
    buffers.push(chunk);
  }
  return JSON.parse(Buffer.concat(buffers).toString("utf8"));
}

export function exchangeHandler({ origin, project, token }) {
  // The origin is an operator setting. Requests may select a direction, never a URL, header or path.
  if (typeof origin !== "string" || !/^(https:\/\/[a-z0-9.-]+(:[0-9]+)?|http:\/\/127\.0\.0\.1:[0-9]+)$/.test(origin)
      || new URL(origin).origin !== origin || !project?.trim() || !token?.trim() || /[\r\n]/.test(token)) {
    throw new Error("Invalid mesh configuration");
  }
  return async args => {
    try {
      const { direction, scopes, data, cursor } = args;
      if (args.origin !== origin || args.project !== project || !Array.isArray(scopes)
          || !scopes.length || scopes.length > 2 || new Set(scopes).size !== scopes.length
          || !scopes.every(name => collections.includes(name))) throw new Error();
      const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
      const options = { headers, redirect: "error", signal: AbortSignal.timeout(4000) };
      if (direction === "push") {
        if (cursor || !validatePage(data, scopes, project)) throw new Error();
        const body = JSON.stringify(data);
        if (Buffer.byteLength(body) > maxBytes) throw new Error();
        const reply = await readResponse(await fetch(origin + "/agentmemory/mesh/receive", { ...options, body, method: "POST" }));
        if (!Number.isSafeInteger(reply.accepted) || reply.accepted < 0 || reply.success !== true) throw new Error();
        return { accepted: reply.accepted };
      }
      if (direction !== "pull" || data !== undefined) throw new Error();
      const params = new URLSearchParams({ project, collections: scopes.join(","), limit: "100" });
      if (cursor !== undefined) {
        if (typeof cursor !== "string" || !cursorPattern.test(cursor)) throw new Error();
        params.set("cursor", cursor);
      }
      const reply = await readResponse(await fetch(origin + "/agentmemory/mesh/export?" + params, options));
      if (reply.nextCursor !== undefined && (typeof reply.nextCursor !== "string" || !cursorPattern.test(reply.nextCursor))) throw new Error();
      const page = Object.fromEntries(scopes.map(name => [name, reply[name]]));
      if (!validatePage(page, scopes, project)) throw new Error();
      if (reply.nextCursor) page.nextCursor = reply.nextCursor;
      return page;
    } catch {
      return { error: "mesh exchange failed" };
    }
  };
}

export function registerExchange(config) {
  const handler = exchangeHandler(config);
  const worker = registerWorker(config.engineUrl, {
    namespace: config.namespace, workerName: "agentmemory-mesh", enableMetricsReporting: false, otel: { enabled: false },
  });
  worker.registerFunction("mesh::exchange", handler);
  return worker;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { AGENTMEMORY_NATIVE_MESH_PROJECT: project, AGENTMEMORY_NATIVE_MESH_ORIGIN: origin,
    AGENTMEMORY_NATIVE_MESH_TOKEN: token, III_ENGINE_URL: engineUrl, III_NAMESPACE: namespace } = process.env;
  if (!engineUrl || !namespace) throw new Error("Set III_ENGINE_URL and III_NAMESPACE");
  const worker = registerExchange({ project, origin, token, engineUrl, namespace });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => worker.shutdown());
}
