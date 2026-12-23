import http from "node:http";
import https from "node:https";
import { getEnvVar, isEnvFileValue } from "./config.js";

type ProxyEnv = Record<string, string>;
type SetProxy = (env: ProxyEnv) => () => void;

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]"];
const BASE_URL_SETTINGS = ["OPENAI_BASE_URL", "OPENAI_EMBEDDING_BASE_URL", "ANTHROPIC_BASE_URL", "MINIMAX_BASE_URL"];

let appliedHere = false;

// A value Node started with wins over one from the env file, whatever its case.
function proxySetting(name: string): { value: string; fromFile: boolean } | undefined {
  const keys = [name.toLowerCase(), name].filter((key) => getEnvVar(key));
  const key = keys.find((candidate) => !isEnvFileValue(candidate)) ?? keys[0];
  return key ? { value: getEnvVar(key)!, fromFile: isEnvFileValue(key) } : undefined;
}

// fetch matches NO_PROXY by host name, with no address ranges.
function hostsToKeepDirect(engineUrl: string): string[] {
  const hostname = (url: string | undefined) => (url && URL.canParse(url) ? new URL(url).hostname : "");
  const loopbackProviders = BASE_URL_SETTINGS
    .map((key) => hostname(getEnvVar(key)))
    .filter((host) => host === "0.0.0.0" || /^127(\.\d+){3}$/.test(host));
  return [...LOOPBACK_HOSTS, hostname(engineUrl), ...loopbackProviders];
}

// Node ignores proxy variables unless NODE_USE_ENV_PROXY is set before it
// starts, which a value in ~/.agentmemory/.env cannot do.
export function applyOutboundProxy(
  engineUrl: string,
  {
    setProxy = (http as unknown as { setGlobalProxyFromEnv?: SetProxy }).setGlobalProxyFromEnv ?? null,
    nodeReadsProxyFlag = process.allowedNodeEnvironmentFlags.has("--use-env-proxy"),
    warn = (message: string) => void process.stderr.write(`[agentmemory] ${message}\n`),
  }: { setProxy?: SetProxy | null; nodeReadsProxyFlag?: boolean; warn?: (message: string) => void } = {},
): (() => void) | undefined {
  const proxyEnv: ProxyEnv = {};
  let fromFile = false;
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY"]) {
    const setting = proxySetting(name);
    if (!setting) continue;
    proxyEnv[name] = setting.value;
    fromFile ||= setting.fromFile;
  }
  if (Object.keys(proxyEnv).length === 0) return undefined;

  if (!setProxy) {
    if (!nodeReadsProxyFlag || fromFile || getEnvVar("NODE_USE_ENV_PROXY") !== "1" || isEnvFileValue("NODE_USE_ENV_PROXY")) {
      warn(
        "A proxy is set, but this Node version cannot apply it at startup, so requests bypass it. " +
          "Export the proxy variables and NODE_USE_ENV_PROXY=1 before starting (Node 22.21 or later), or use Node 24.14 or later, or 25.4 or later.",
      );
    }
    return undefined;
  }

  const noProxy = proxySetting("NO_PROXY")?.value;
  proxyEnv["NO_PROXY"] = noProxy?.trim() === "*"
    ? "*"
    : [...new Set([noProxy, ...hostsToKeepDirect(engineUrl)].filter(Boolean))].join(",");

  try {
    const startedWithProxy = getEnvVar("NODE_USE_ENV_PROXY") === "1" && !isEnvFileValue("NODE_USE_ENV_PROXY");
    const restore = setProxy(proxyEnv);
    appliedHere = !startedWithProxy;
    return () => {
      appliedHere = false;
      restore();
    };
  } catch {
    warn("HTTPS_PROXY or HTTP_PROXY is not a usable proxy URL, so requests bypass the proxy.");
    return undefined;
  }
}

// Mesh sync checks that a peer resolves to a public address. A proxy resolves the
// name again on its side, so peers keep the direct route they had before.
export async function fetchBypassingAppliedProxy(url: string, init: RequestInit): Promise<Response> {
  if (!appliedHere) return fetch(url, init);
  const transport = url.startsWith("https:") ? https : http;
  const agent = new transport.Agent({ proxyEnv: null } as unknown as http.AgentOptions);
  return new Promise<Response>((resolve, reject) => {
    const request = transport.request(
      url,
      {
        agent,
        method: init.method ?? "GET",
        headers: init.headers as Record<string, string> | undefined,
        signal: init.signal ?? undefined,
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          response.resume();
          reject(new TypeError("unexpected redirect"));
          return;
        }
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          // A throw inside this listener would end the process.
          try {
            const body = status === 204 || status === 205 ? null : Buffer.concat(chunks);
            resolve(new Response(body, { status }));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on("error", reject);
    request.end(init.body as string | undefined);
  }).finally(() => agent.destroy());
}
