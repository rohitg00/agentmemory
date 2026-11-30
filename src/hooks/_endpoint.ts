import { lookup as systemLookup, type LookupAddress } from "node:dns";
import { request as httpRequest, type ClientRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { isLoopbackUrl, readEnvFileValue, resolveClientSecret } from "../secret-store.js";

const OPTION_PREFIX = "CLAUDE_PLUGIN_OPTION_";
const DEFAULT_URL = "http://localhost:3111";

const LOCALHOST_ADDRESSES: LookupAddress[] = [
  { address: "127.0.0.1", family: 4 },
  { address: "::1", family: 6 },
];

const pinnedLoopbackLookup: LookupFunction = (hostname, options, callback) => {
  if (hostname !== "localhost.") {
    if (options.all) {
      systemLookup(hostname, { ...options, all: true }, (error, addresses) => callback(error, addresses));
    } else {
      systemLookup(hostname, { ...options, all: false }, (error, address, family) => callback(error, address, family));
    }
    return;
  }
  const addresses = options.family === 4 || options.family === 6
    ? LOCALHOST_ADDRESSES.filter((entry) => entry.family === options.family)
    : LOCALHOST_ADDRESSES;
  if (options.all) {
    callback(null, addresses);
    return;
  }
  const first = addresses[0] ?? LOCALHOST_ADDRESSES[0]!;
  callback(null, first.address, first.family);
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
        const status = response.statusCode ?? 0;
        try {
          const webResponse = new Response(status === 204 || status === 205 || status === 304 ? null : Buffer.concat(chunks), {
            status,
            statusText: response.statusMessage,
            headers: responseHeaders(response.headers),
          });
          cleanup();
          resolve(webResponse);
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
    request.on("error", fail);
    if (init.signal?.aborted) queueMicrotask(abort);
    else init.signal?.addEventListener("abort", abort, { once: true });
    if (body !== undefined) request.write(body);
    request.end();
  });
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;

function rewrittenRedirectInit(init: RequestInit, status: number): RequestInit {
  const method = (init.method ?? "GET").toUpperCase();
  const rewrite = status === 303 ? method !== "GET" && method !== "HEAD" : (status === 301 || status === 302) && method === "POST";
  if (!rewrite) return init;
  const headers = new Headers(init.headers);
  headers.delete("content-length");
  headers.delete("content-type");
  return { ...init, method: "GET", body: undefined, headers };
}

function crossOriginRedirectInit(init: RequestInit): RequestInit {
  const headers = new Headers(init.headers);
  headers.delete("authorization");
  headers.delete("cookie");
  headers.delete("proxy-authorization");
  return { ...init, headers };
}

function redirectTransportAllowed(url: URL): boolean {
  return url.protocol === "https:" || url.hostname === "localhost." || isLoopbackUrl(url.href);
}

function redirectAwareRequest(url: URL, init: RequestInit): Promise<Response> {
  if (url.hostname === "localhost.") return pinnedLoopbackRequest(url, init);
  return fetch(url, { ...init, redirect: "manual" });
}

async function pinnedLoopbackFetch(url: URL, init: RequestInit, redirectCount = 0): Promise<Response> {
  const response = await redirectAwareRequest(url, init);
  if (!REDIRECT_STATUSES.has(response.status)) return response;
  const mode = init.redirect ?? "follow";
  if (mode === "manual") return response;
  if (mode === "error") throw new TypeError(`unexpected redirect: ${response.status}`);
  const location = response.headers.get("location");
  if (!location) return response;
  if (redirectCount >= MAX_REDIRECTS) throw new TypeError("maximum redirects reached");
  const next = new URL(location, url);
  if (!["http:", "https:"].includes(next.protocol)) throw new TypeError(`unsupported redirect protocol: ${next.protocol}`);
  if (!redirectTransportAllowed(next)) throw new TypeError("redirect target must use HTTPS unless it is a loopback address");
  let nextInit = rewrittenRedirectInit(init, response.status);
  if (next.origin !== url.origin) nextInit = crossOriginRedirectInit(nextInit);
  return pinnedLoopbackFetch(next, nextInit, redirectCount + 1);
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
  return pinnedLoopbackFetch(url, init);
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
  const url = (
    hookSetting("AGENTMEMORY_URL", env) ||
    filled(readEnvFileValue("AGENTMEMORY_URL"))?.trim() ||
    DEFAULT_URL
  ).replace(/\/+$/, "");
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
