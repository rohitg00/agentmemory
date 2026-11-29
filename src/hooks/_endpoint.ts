import { lookup as systemLookup, type LookupAddress } from "node:dns";
import { request as httpRequest, type ClientRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { isLoopbackUrl, readEnvFileValue, resolveClientSecret } from "../secret-store.js";

const OPTION_PREFIX = "CLAUDE_PLUGIN_OPTION_";
const DEFAULT_URL = "http://localhost:3111";

function loopbackAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  const ipv4 = normalized.startsWith("::ffff:") ? normalized.slice(7) : normalized;
  return normalized === "::1" || /^127(?:\.\d{1,3}){3}$/.test(ipv4);
}

const pinnedLoopbackLookup: LookupFunction = (hostname, options, callback) => {
  if (hostname !== "localhost.") {
    if (options.all) {
      systemLookup(hostname, { ...options, all: true }, (error, addresses) => callback(error, addresses));
    } else {
      systemLookup(hostname, { ...options, all: false }, (error, address, family) => callback(error, address, family));
    }
    return;
  }
  systemLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) {
      callback(error, "", 0);
      return;
    }
    const first = addresses[0];
    if (!first || addresses.some((entry: LookupAddress) => !loopbackAddress(entry.address))) {
      const failure = new Error("localhost. did not resolve to a loopback address") as NodeJS.ErrnoException;
      failure.code = "ENOTFOUND";
      callback(failure, "", 0);
      return;
    }
    if (options.all) callback(null, addresses);
    else callback(null, first.address, first.family);
  });
};

function requestBody(body: RequestInit["body"]): Buffer | string | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError("unsupported request body for a pinned loopback request");
}

function responseHeaders(raw: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, entry);
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  return headers;
}

function pinnedLoopbackRequest(url: URL, init: RequestInit): Promise<Response> {
  let body: Buffer | string | undefined;
  try {
    body = requestBody(init.body);
  } catch (error) {
    return Promise.reject(error);
  }
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => {
      headers[name] = value;
    });
    let request: ClientRequest;
    const abort = () => {
      request.destroy(new DOMException("The operation was aborted", "AbortError"));
    };
    const cleanup = () => init.signal?.removeEventListener("abort", abort);
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const makeRequest = url.protocol === "https:" ? httpsRequest : httpRequest;
    request = makeRequest(url, {
      method: init.method ?? "GET",
      headers,
      lookup: pinnedLoopbackLookup,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", fail);
      response.on("end", () => {
        cleanup();
        const status = response.statusCode ?? 0;
        if (init.redirect === "error" && status >= 300 && status < 400) {
          reject(new TypeError(`unexpected redirect: ${status}`));
          return;
        }
        resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), {
          status,
          statusText: response.statusMessage,
          headers: responseHeaders(response.headers),
        }));
      });
    });
    request.on("error", fail);
    if (init.signal?.aborted) queueMicrotask(abort);
    else init.signal?.addEventListener("abort", abort, { once: true });
    if (body !== undefined) request.write(body);
    request.end();
  });
}

export function fetchWithLoopbackPinning(input: string, init: RequestInit = {}): Promise<Response> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return fetch(input, init);
  }
  if (url.hostname !== "localhost." || !["http:", "https:"].includes(url.protocol)) {
    return fetch(input, init);
  }
  return pinnedLoopbackRequest(url, init);
}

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

export function resolveSettingSecret(url: string, env: NodeJS.ProcessEnv = process.env): string {
  const secretEnv: NodeJS.ProcessEnv = { ...env };
  const explicit = hookSetting("AGENTMEMORY_SECRET", env);
  if (explicit === undefined) delete secretEnv["AGENTMEMORY_SECRET"];
  else secretEnv["AGENTMEMORY_SECRET"] = explicit;
  return resolveClientSecret(url, secretEnv);
}

export function secretTransportAllowed(url: string): boolean {
  try {
    return new URL(url).protocol === "https:" || isLoopbackUrl(url);
  } catch {
    return false;
  }
}

export function pinLoopbackUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.hostname === "localhost.") {
      url.hostname = "127.0.0.1";
      return url.href.replace(/\/$/, "");
    }
  } catch {}
  return value;
}

export function resolveHookEndpoint(env: NodeJS.ProcessEnv = process.env): HookEndpoint {
  const url =
    hookSetting("AGENTMEMORY_URL", env) ||
    filled(readEnvFileValue("AGENTMEMORY_URL"))?.trim() ||
    DEFAULT_URL;
  const transportUrl = pinLoopbackUrl(url);
  const secret = resolveSettingSecret(transportUrl, env);
  const blocked = !secretTransportAllowed(transportUrl);
  return { url, secret: blocked ? "" : secret, blocked };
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

export function hookAuthHeaders(endpoint: HookEndpoint): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (endpoint.secret) h["Authorization"] = `Bearer ${endpoint.secret}`;
  return h;
}
