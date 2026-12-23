import http from "node:http";
import { getEnvVar, isEnvFileValue } from "./config.js";

type ProxyEnv = Record<string, string>;
type SetProxy = (env: ProxyEnv) => () => void;

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]"];

// Node ignores proxy variables unless NODE_USE_ENV_PROXY is set before it
// starts, which a value in ~/.agentmemory/.env cannot do.
export function applyOutboundProxy(
  engineUrl: string,
  {
    setProxy = (http as unknown as { setGlobalProxyFromEnv?: SetProxy }).setGlobalProxyFromEnv ?? null,
    warn = (message: string) => void process.stderr.write(`[agentmemory] ${message}\n`),
  }: { setProxy?: SetProxy | null; warn?: (message: string) => void } = {},
): (() => void) | undefined {
  const proxyEnv: ProxyEnv = {};
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY"]) {
    const value = getEnvVar(name.toLowerCase()) || getEnvVar(name);
    if (value) proxyEnv[name] = value;
  }
  if (Object.keys(proxyEnv).length === 0) return undefined;

  if (!setProxy) {
    if (getEnvVar("NODE_USE_ENV_PROXY") !== "1" || isEnvFileValue("NODE_USE_ENV_PROXY")) {
      warn(
        "A proxy is set, but this Node version cannot apply it at startup, so requests bypass it. " +
          "Export NODE_USE_ENV_PROXY=1 before starting (Node 22.21 or later), or use Node 24.14 or later.",
      );
    }
    return undefined;
  }

  const configuredNoProxy = getEnvVar("no_proxy") || getEnvVar("NO_PROXY");
  const noProxy = [configuredNoProxy, ...LOOPBACK_HOSTS];
  if (URL.canParse(engineUrl)) noProxy.push(new URL(engineUrl).hostname);
  proxyEnv["NO_PROXY"] = configuredNoProxy?.trim() === "*"
    ? "*"
    : [...new Set(noProxy.filter(Boolean))].join(",");

  try {
    return setProxy(proxyEnv);
  } catch {
    warn("HTTPS_PROXY or HTTP_PROXY is not a usable proxy URL, so requests bypass the proxy.");
    return undefined;
  }
}
