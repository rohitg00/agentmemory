import { isLoopbackUrl, managedDaemonSecret, readClientFileSettings, readEnvFileValue, resolveClientSecret, secretTransportAllowed } from "../secret-store.js";
import { capAgentId } from "../utils/utf16.js";

export { secretTransportAllowed };

const OPTION_PREFIX = "CLAUDE_PLUGIN_OPTION_";
const DEFAULT_URL = "http://localhost:3111";

export interface HookEndpoint {
  url: string;
  secret: string;
  blocked: boolean;
}

function filled(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || (trimmed.startsWith("${") && trimmed.endsWith("}"))) return undefined;
  return value;
}

export function hookSetting(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const optionKey = `${OPTION_PREFIX}${name}`;
  const option = filled(env[optionKey])?.trim();
  if (option) return option;
  if (name === "AGENTMEMORY_SECRET" && optionKey in env) return undefined;
  return filled(env[name]);
}

// The machine the agent runs on knows its identity. A shared daemon only knows
// its own.
export function hookAgentId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = hookSetting("AGENT_ID", env);
  return raw ? capAgentId(raw) : undefined;
}

export function codexHookEnabled(name: "AGENTMEMORY_CODEX_TURNS" | "AGENTMEMORY_RETAIN_TURN_TEXT"): boolean {
  return (process.env[name] ?? readEnvFileValue(name)) === "true";
}

export function contextInjectionEnabled(): boolean {
  const name = "AGENTMEMORY_INJECT_CONTEXT";
  return (process.env[name] ?? readEnvFileValue(name)) === "true";
}

export function endpointSettings(env: NodeJS.ProcessEnv = process.env) {
  const hostUrl = hookSetting("AGENTMEMORY_URL", env);
  const file = env.AGENTMEMORY_CREDENTIAL_MODE === "explicit"
    ? undefined : readClientFileSettings(env.AGENTMEMORY_ENV_FILE);
  const url = hostUrl || file?.url || DEFAULT_URL;
  const fromFile = !hostUrl && !!file?.url;
  const inheritedUrl = filled(env.AGENTMEMORY_URL);
  const changed = inheritedUrl && inheritedUrl.replace(/\/+$/, "") !== url.replace(/\/+$/, "");
  const secret = changed && !(`${OPTION_PREFIX}AGENTMEMORY_SECRET` in env)
    ? undefined : hookSetting("AGENTMEMORY_SECRET", env);
  return {
    url,
    fromFile,
    resolveSecret: () => {
      // Changing the destination in a file cannot redirect the host's credentials.
      if (fromFile && new URL(url).href.replace(/\/+$/, "") !== DEFAULT_URL) {
        if (!isLoopbackUrl(url) || !secretTransportAllowed(url)) return "";
        return file.secret || managedDaemonSecret(url);
      }
      return resolveClientSecret(url, { ...env, AGENTMEMORY_SECRET: secret }, file);
    },
  };
}

export function resolveHookEndpoint(env: NodeJS.ProcessEnv = process.env): HookEndpoint {
  const { url, resolveSecret } = endpointSettings(env);
  const blocked = !secretTransportAllowed(url);
  return { url, secret: blocked ? "" : resolveSecret(), blocked };
}

let blockedNoticeShown = false;

export function reportBlockedTransport(endpoint: HookEndpoint): boolean {
  if (!endpoint.blocked) return false;
  if (!blockedNoticeShown) {
    blockedNoticeShown = true;
    process.stderr.write(
      "[agentmemory] AGENTMEMORY_URL must use HTTPS unless it is a loopback address. Nothing was sent.\n",
    );
  }
  return true;
}

let rejectedLoginNoticeShown = false;

export function reportRejectedLogin(status: number): void {
  if (rejectedLoginNoticeShown || (status !== 401 && status !== 403)) return;
  rejectedLoginNoticeShown = true;
  process.stderr.write(
    `[agentmemory] The server rejected authentication (HTTP ${status}). Check AGENTMEMORY_SECRET.\n`,
  );
}

export function hookAuthHeaders(endpoint: HookEndpoint): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (endpoint.secret) h["Authorization"] = `Bearer ${endpoint.secret}`;
  return h;
}
