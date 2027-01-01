import "server-only";
import { readRequestBody } from "@modelcontextprotocol/server";
import { jwtVerify, SignJWT } from "jose";
import { catalogOrigin } from "./catalog-origin";

const SESSION = "/api/session";
const METADATA = "/.well-known/oauth-protected-resource";
const GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const SCOPE = "session:read";
const headers = { "cache-control": "no-store", pragma: "no-cache" };

function configuration(request: Request) {
  const value = process.env.AGENTMEMORY_CATALOG_SIGNING_KEY;
  const issuer = catalogOrigin(request);
  if (!issuer || !value || !/^[A-Za-z0-9_-]{43}$/.test(value)) return;
  return {
    issuer, key: Buffer.from(value, "base64url"),
    assertion: { typ: "agent-assertion+jwt", audience: issuer + "/oauth2/token", ttl: 600 },
    access: { typ: "agent-session+jwt", audience: issuer + SESSION, ttl: 300 },
  };
}

function error(code: string, status = 400) {
  return Response.json({ error: code }, { status, headers });
}

export function resourceMetadata(request: Request) {
  const config = configuration(request);
  if (!config) return error("not_found", 404);
  const { issuer, access } = config;
  const session = new URL(request.url).pathname === METADATA + SESSION;
  return Response.json({
    resource: session ? access.audience : issuer,
    resource_name: session ? "AgentMemory setup session" : "AgentMemory setup guides",
    authorization_servers: [issuer], scopes_supported: [SCOPE], bearer_methods_supported: ["header"],
    resource_documentation: issuer + "/auth.md",
  }, { headers });
}

export function serverMetadata(request: Request) {
  const config = configuration(request);
  if (!config) return error("not_found", 404);
  const { issuer, assertion, access } = config;
  return Response.json({
    issuer, token_endpoint: assertion.audience, grant_types_supported: [GRANT],
    protected_resources: [issuer, access.audience],
    response_types_supported: [], token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
    agent_auth: {
      identity_endpoint: issuer + "/agent/identity",
      identity_types_supported: ["anonymous"],
      skill: issuer + "/auth.md",
    },
  }, { headers });
}

async function readBody(request: Request, type: string, issuer: string) {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== issuer) return error("forbidden", 403);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== type) {
    return error("invalid_request", 415);
  }
  const body = await readRequestBody(request, 8192);
  return body.tooLarge ? error("invalid_request", 413) : body.text;
}

type Config = NonNullable<ReturnType<typeof configuration>>;
type Credential = "access" | "assertion";

function issue(config: Config, subject: string, credential: Credential, now: number) {
  const kind = config[credential];
  return new SignJWT({ scope: SCOPE }).setProtectedHeader({ alg: "HS256", typ: kind.typ })
    .setIssuer(config.issuer).setSubject(subject).setAudience(kind.audience).setJti(crypto.randomUUID())
    .setIssuedAt(now).setExpirationTime(now + kind.ttl).sign(config.key);
}

async function verify(config: Config, token: string, credential: Credential) {
  const kind = config[credential];
  try {
    const { payload } = await jwtVerify(token, config.key, {
      issuer: config.issuer, algorithms: ["HS256"], typ: kind.typ, audience: kind.audience,
      requiredClaims: ["sub", "exp", "iat"], maxTokenAge: kind.ttl,
    });
    if (payload.scope === SCOPE && payload.sub) return payload;
  } catch {
    return undefined;
  }
}

export async function register(request: Request) {
  const config = configuration(request);
  if (!config) return error("not_found", 404);
  const body = await readBody(request, "application/json", config.issuer);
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
    identity_assertion: await issue(config, id, "assertion", now),
    assertion_expires: new Date((now + config.assertion.ttl) * 1000).toISOString(),
    pre_claim_scopes: [SCOPE], post_claim_scopes: [],
  }, { headers });
}

export async function exchange(request: Request) {
  const config = configuration(request);
  if (!config) return error("not_found", 404);
  const body = await readBody(request, "application/x-www-form-urlencoded", config.issuer);
  if (body instanceof Response) return body;
  const form = new URLSearchParams(body);
  const token = form.get("assertion");
  if (new Set(form.keys()).size !== form.size || !token) return error("invalid_request");
  if (form.get("grant_type") !== GRANT) return error("unsupported_grant_type");
  if (form.has("resource") && form.get("resource") !== config.access.audience) return error("invalid_target");
  if (form.has("scope") && form.get("scope") !== SCOPE) return error("invalid_scope");
  const grant = await verify(config, token, "assertion");
  if (!grant?.sub) return error("invalid_grant");
  return Response.json({
    access_token: await issue(config, grant.sub, "access", Math.floor(Date.now() / 1000)),
    token_type: "Bearer", expires_in: config.access.ttl, scope: SCOPE,
  }, { headers });
}

export async function session(request: Request) {
  const config = configuration(request);
  if (!config) return error("not_found", 404);
  if (new URL(request.url).search) return error("invalid_request");
  const token = request.headers.get("authorization")?.match(/^Bearer ([^\s]+)$/i)?.[1];
  const grant = token && await verify(config, token, "access");
  if (!grant) {
    const challenge = `Bearer resource_metadata="${config.issuer}${METADATA}${SESSION}"`;
    return Response.json({ error: "unauthorized" }, {
      status: 401, headers: { ...headers, "www-authenticate": challenge },
    });
  }
  return Response.json({
    registration_id: grant.sub, scope: SCOPE, expires_at: grant.exp, catalog: config.issuer + "/api/agents",
  }, { headers });
}

export function authGuide(request: Request) {
  const config = configuration(request);
  const origin = config?.issuer ?? catalogOrigin(request) ?? "";
  const publicAccess = `# AgentMemory access

Read public setup guides at ${origin}/api/agents or use ${origin}/mcp without credentials.
This site never reads your memories. Never send a local secret or workspace token here.
For your own server see ${origin}/security.
`;
  return new Response(publicAccess + (config ? instructions(config) : ""), {
    headers: { ...headers, "content-type": "text/markdown; charset=utf-8" },
  });
}

function instructions({ issuer, assertion, access }: Config) {
  return `
## Discover

Only GET /api/session requires a token. Follow its WWW-Authenticate challenge to
${issuer}${METADATA}${SESSION} and read
${issuer}/.well-known/oauth-authorization-server on the listed issuer.
Check the agent_auth block before registering. Stay on this origin and use HTTPS outside loopback.

## Pick a method

Only anonymous sessions are supported. There is no account, service_auth or external identity assertion.

## Register

POST {"type":"anonymous"} as application/json to the identity_endpoint at ${issuer}/agent/identity.
Keep the returned identity_assertion in memory until assertion_expires. Never share it in chat.

## Claim

Skip this step. Anonymous sessions cannot be claimed or upgraded.

## Exchange

POST application/x-www-form-urlencoded to ${assertion.audience} with grant_type=${GRANT},
assertion set to the returned identity_assertion and resource=${access.audience}.
The sole scope is ${SCOPE}.

## Use the access_token

GET ${access.audience} with Authorization: Bearer followed by the access_token.
Verify registration_id, scope and expires_at. This token only reads its own session.

## Errors

Correct invalid_request or invalid_scope before retrying. On 401 exchange a valid assertion once.
For invalid_grant discard the assertion and start again.

## Revocation

Discard both credentials to end use. There is no revocation endpoint. Assertions expire after
${assertion.ttl} seconds and access tokens after ${access.ttl} seconds.

[Agent authentication profile](https://github.com/workos/auth.md)
`;
}
