import "server-only";
import { readRequestBody } from "@modelcontextprotocol/server";
import { jwtVerify, SignJWT } from "jose";
import { SITE_URL } from "./site";

const TOKEN = SITE_URL + "/oauth2/token";
const GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const SCOPE = "session:read";
const headers = { "cache-control": "no-store", pragma: "no-cache" };

function signingKey() {
  const value = process.env.AGENTMEMORY_CATALOG_SIGNING_KEY;
  if (value && /^[A-Za-z0-9_-]{43}$/.test(value)) return Buffer.from(value, "base64url");
}

function error(code: string, status = 400) {
  return Response.json({ error: code }, { status, headers });
}

export function resourceMetadata() {
  if (!signingKey()) return error("not_found", 404);
  return Response.json({
    resource: SITE_URL, resource_name: "AgentMemory setup session",
    authorization_servers: [SITE_URL], scopes_supported: [SCOPE], bearer_methods_supported: ["header"],
    resource_documentation: SITE_URL + "/auth.md",
  }, { headers });
}

export function serverMetadata() {
  if (!signingKey()) return error("not_found", 404);
  return Response.json({
    issuer: SITE_URL, token_endpoint: TOKEN, grant_types_supported: [GRANT],
    response_types_supported: [], token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
    agent_auth: {
      identity_endpoint: SITE_URL + "/agent/identity",
      identity_types_supported: ["anonymous"],
      skill: SITE_URL + "/auth.md",
    },
  }, { headers });
}

async function readBody(request: Request, type: string) {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== SITE_URL) return error("forbidden", 403);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== type) {
    return error("invalid_request", 415);
  }
  const body = await readRequestBody(request, 8192);
  return body.tooLarge ? error("invalid_request", 413) : body.text;
}

const assertion = { typ: "agent-assertion+jwt", audience: TOKEN, ttl: 600 };
const access = { typ: "agent-session+jwt", audience: SITE_URL, ttl: 300 };

function issue(key: Uint8Array, subject: string, kind: typeof assertion, now: number) {
  return new SignJWT({ scope: SCOPE }).setProtectedHeader({ alg: "HS256", typ: kind.typ })
    .setIssuer(SITE_URL).setSubject(subject).setAudience(kind.audience).setJti(crypto.randomUUID())
    .setIssuedAt(now).setExpirationTime(now + kind.ttl).sign(key);
}

async function verify(key: Uint8Array, token: string, kind: typeof assertion) {
  try {
    const { payload } = await jwtVerify(token, key, {
      issuer: SITE_URL, algorithms: ["HS256"], typ: kind.typ, audience: kind.audience,
      requiredClaims: ["sub", "exp", "iat"], maxTokenAge: kind.ttl,
    });
    if (payload.scope === SCOPE && payload.sub) return payload;
  } catch {
    return undefined;
  }
}

export async function register(request: Request) {
  const key = signingKey();
  if (!key) return error("not_found", 404);
  const body = await readBody(request, "application/json");
  if (body instanceof Response) return body;
  try {
    const input = JSON.parse(body);
    if (input?.type !== "anonymous" || Object.keys(input).length !== 1) return error("invalid_request");
  } catch {
    return error("invalid_request");
  }
  const id = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  return Response.json({
    registration_id: id, registration_type: "anonymous",
    identity_assertion: await issue(key, id, assertion, now),
    assertion_expires: new Date((now + assertion.ttl) * 1000).toISOString(),
    pre_claim_scopes: [SCOPE], post_claim_scopes: [],
  }, { headers });
}

export async function exchange(request: Request) {
  const key = signingKey();
  if (!key) return error("not_found", 404);
  const body = await readBody(request, "application/x-www-form-urlencoded");
  if (body instanceof Response) return body;
  const form = new URLSearchParams(body);
  const token = form.get("assertion");
  if (new Set(form.keys()).size !== form.size || !token) return error("invalid_request");
  if (form.get("grant_type") !== GRANT) return error("unsupported_grant_type");
  if (form.has("resource") && form.get("resource") !== SITE_URL) return error("invalid_target");
  if (form.has("scope") && form.get("scope") !== SCOPE) return error("invalid_scope");
  const grant = await verify(key, token, assertion);
  if (!grant?.sub) return error("invalid_grant");
  return Response.json({
    access_token: await issue(key, grant.sub, access, Math.floor(Date.now() / 1000)),
    token_type: "Bearer", expires_in: access.ttl, scope: SCOPE,
  }, { headers });
}

export async function session(request: Request) {
  const key = signingKey();
  if (!key) return error("not_found", 404);
  const token = request.headers.get("authorization")?.match(/^Bearer ([^\s]+)$/i)?.[1];
  const grant = token && await verify(key, token, access);
  if (!grant) {
    const challenge = `Bearer resource_metadata="${SITE_URL}/.well-known/oauth-protected-resource"`;
    return Response.json({ error: "unauthorized" }, {
      status: 401, headers: { ...headers, "www-authenticate": challenge },
    });
  }
  return Response.json({
    registration_id: grant.sub, scope: SCOPE, expires_at: grant.exp, catalog: SITE_URL + "/api/agents",
  }, { headers });
}

export function authGuide() {
  const publicAccess = `# AgentMemory access

Read public setup guides at ${SITE_URL}/api/agents or use ${SITE_URL}/mcp without credentials.
This site never reads your memories. Never send a local secret or workspace token here.
For your own server see ${SITE_URL}/security.
`;
  const instructions = `
## Discover

Only GET /api/session requires a token. Follow its WWW-Authenticate challenge to
${SITE_URL}/.well-known/oauth-protected-resource and read
${SITE_URL}/.well-known/oauth-authorization-server on the listed issuer.
Check the agent_auth block before registering. Use HTTPS on this origin only.

## Pick a method

Only anonymous sessions are supported. There is no account, service_auth or external identity assertion.

## Register

POST {"type":"anonymous"} as application/json to the identity_endpoint at ${SITE_URL}/agent/identity.
Keep the returned identity_assertion in memory until assertion_expires. Never share it in chat.

## Claim

Skip this step. Anonymous sessions cannot be claimed or upgraded.

## Exchange

POST application/x-www-form-urlencoded to ${TOKEN} with grant_type=${GRANT},
assertion set to the returned identity_assertion and resource=${SITE_URL}.
The sole scope is ${SCOPE}.

## Use the access_token

GET ${SITE_URL}/api/session with Authorization: Bearer followed by the access_token.
Verify registration_id, scope and expires_at. This token only reads its own session.

## Errors

Correct invalid_request or invalid_scope before retrying. On 401 exchange a valid assertion once.
For invalid_grant discard the assertion and start again.

## Revocation

Discard both credentials to end use. There is no revocation endpoint. Assertions expire after
${assertion.ttl} seconds and access tokens after ${access.ttl} seconds.

[Agent authentication profile](https://github.com/workos/auth.md)
`;
  return new Response(publicAccess + (signingKey() ? instructions : ""), {
    headers: { ...headers, "content-type": "text/markdown; charset=utf-8" },
  });
}
