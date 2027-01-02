import assert from "node:assert/strict";
import { get as httpGet } from "node:http";
import { decodeJwt } from "jose";
import { describe, test } from "node:test";
import { setupSite } from "./discovery-server.mjs";

const site = "https://www.agent-memory.dev";
const get = setupSite();
const read = async path => {
  const response = await get(path, { headers: { accept: "application/json" } });
  assert.equal(response.status, 200, path);
  return response.json();
};

test("discovery links lead to public guides, separate from the self-hosted memory API", async () => {
  const home = await get("/");
  assert.match(home.headers.get("link"), /<\/api\/openapi.json>; rel="service-desc"/);
  const html = await home.text();
  assert.match(html, /<title>AgentMemory.*MCP memory server/i);
  const visible = html.replace(/<script[\s\S]*?<\/script>/g, "");
  assert.match(visible, /<h2[^>]*>[^<]*MCP memory server/i);
  assert.match(visible, /multi-hop retrieval/i);
  for (const path of ["/agents.md", "/index.md", "/llms.txt", "/llms-full.txt"]) {
    const guide = await (await get(path)).text();
    assert.ok(guide.includes(site + "/mcp/server-card") && guide.includes(site + "/api/openapi.json"), path);
    assert.ok(guide.includes("`" + site + "/mcp`") && !guide.includes("](" + site + "/mcp)"), path);
  }
  const api = await read("/api/openapi.json");
  assert.deepEqual(api.servers, [{ url: site }]);
  const local = await read("/openapi.json");
  assert.match(local.servers[0].url, /^http:\/\/localhost:3111/);
  const { linkset } = await read("/.well-known/api-catalog");
  assert.equal(linkset.find(entry => entry.anchor === site + "/api/agents")["service-desc"][0].href, site + "/api/openapi.json");
  const { agents } = await read("/api/agents");
  const directory = await read("/agents.json");
  assert.deepEqual(agents.map(a => a.id), directory.agents.map(a => a.id));
  for (const agent of agents) {
    assert.equal(agent.url, site + "/api/agents/" + agent.id);
    const guide = await read(new URL(agent.url).pathname);
    assert.deepEqual(guide.agent, directory.agents.find(a => a.id === agent.id));
  }
  assert.equal((await get("/api/agents/missing")).status, 404);
  assert.deepEqual(await read("/api/agents/%63odex"), await read("/api/agents/codex"));
  for (const id of ["codex%2F", "%2563odex", "%ZZ"]) {
    assert.equal((await get("/api/agents/" + id)).status, 404, id);
  }
  assert.equal((await get("/api/agents/codex", { method: "POST" })).status, 405);
});

test("install links open the same listings in HTML, Markdown and the setup API", async () => {
  const home = await (await get("/")).text();
  for (const [id, url] of [
    ["claude-code", "https://claude.ai/customize/plugins/id/4eb40623-cdd6-4992-b676-e62f0a830327%40anthropic-plugin-directory?via=directory"],
    ["codex", "https://chatgpt.com/plugins/plugins_6ac50a1b89948191906ff15c72357972"],
    ["orca", "https://orca.dev/plugins/rohitg00/agentmemory"],
  ]) {
    const { agent } = await read("/api/agents/" + id);
    assert.equal(agent.listing.url, url);
    const html = await (await get("/agents/" + id)).text();
    const md = await (await get("/agents/" + id + ".md")).text();
    for (const page of [home, html]) assert.ok(page.includes(`href="${url}"`), id);
    assert.ok(md.includes(`](${url})`), id);
  }
});

const post = (body, type = "application/json") => ({ method: "POST", headers: { "content-type": type }, body });

async function rpc(method, params) {
  const options = post(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
  options.headers.accept = "application/json, text/event-stream";
  const response = await get("/mcp", options);
  assert.equal(response.status, 200);
  const body = await response.text();
  return JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body);
}

test("the advertised Streamable HTTP server exposes only the public catalog", async () => {
  const catalog = await read("/.well-known/ai-catalog.json");
  assert.equal(catalog.specVersion, "0.9");
  assert.deepEqual(await read("/.well-known/ard.json"), catalog);
  const [entry] = catalog.entries;
  assert.equal(entry.url, site + "/mcp/server-card");
  const card = await read("/mcp/server-card");
  assert.equal(entry.displayName, card.title);
  assert.deepEqual(await read("/.well-known/mcp/server-card.json"), card);
  assert.deepEqual(card.remotes, [{ type: "streamable-http", url: site + "/mcp" }]);
  const init = await rpc("initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "catalog-test", version: "1" },
  });
  assert.equal(init.result.serverInfo.name, card.name);
  assert.match(init.result.instructions, /list_agents.*get_agent_setup/);
  assert.equal(init.result.serverInfo.version, card.version);
  const { tools } = (await rpc("tools/list", {})).result;
  assert.deepEqual(tools.map(t => t.name).sort(), ["get_agent_setup", "list_agents"]);
  assert.ok(tools.every(t => t.annotations.readOnlyHint && t.inputSchema.additionalProperties === false));
  const call = (name, args) => rpc("tools/call", { name, arguments: args });
  const { paths } = await read("/api/openapi.json");
  for (const { get } of Object.values(paths)) {
    const tool = tools.find(t => t.name === get.operationId);
    assert.deepEqual(tool.outputSchema.properties, get.responses[200].content["application/json"].schema.properties);
  }
  for (const [name, args, path] of [
    ["list_agents", {}, "/api/agents"], ["get_agent_setup", { id: "codex" }, "/api/agents/codex"],
  ]) {
    const { result } = await call(name, args);
    assert.deepEqual(result.structuredContent, await read(path));
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  }
  assert.ok((await call("memory_save", {})).error);
  for (const args of [{}, { id: "unknown" }, { id: "../private" }, { id: "codex", project: "test" }]) {
    assert.equal((await call("get_agent_setup", args)).result.isError, true);
  }
  const crossSite = post("{}");
  crossSite.headers.origin = "https://other.example";
  assert.equal((await get("/mcp", crossSite)).status, 403);
  assert.equal((await get("/mcp", post(" ".repeat(17000)))).status, 413);
});

test("anonymous identity grants access only to its own session", { skip: !!process.env.SITE_TEST_URL }, async () => {
  const origin = get.base();
  const url = origin + "/api/session";
  const root = await read("/.well-known/oauth-protected-resource");
  assert.equal(root.resource, origin);
  const unauthorized = await fetch(url);
  assert.equal(unauthorized.status, 401);
  const metadata = unauthorized.headers.get("www-authenticate").match(/resource_metadata="([^"]+)"/)[1];
  assert.equal(metadata, origin + "/.well-known/oauth-protected-resource/api/session");
  const resource = await (await fetch(metadata)).json();
  assert.equal(resource.resource, url);
  assert.deepEqual(resource.authorization_servers, [origin]);
  const issuer = await (await fetch(resource.authorization_servers[0] + "/.well-known/oauth-authorization-server")).json();
  assert.deepEqual(resource.authorization_servers, [issuer.issuer]);
  assert.deepEqual(root.authorization_servers, [issuer.issuer]);
  assert.ok(issuer.protected_resources.includes(url));
  assert.deepEqual(issuer.agent_auth.identity_types_supported, ["anonymous"]);
  assert.equal(issuer.agent_auth.skill, origin + "/auth.md");
  assert.equal(issuer.agent_auth.identity_endpoint, origin + "/agent/identity");
  assert.equal(issuer.token_endpoint, origin + "/oauth2/token");
  const guide = await (await fetch(issuer.agent_auth.skill)).text();
  assert.ok(!guide.includes(site) && guide.includes("resource=" + url));
  assert.ok(guide.includes(metadata) && guide.includes(issuer.agent_auth.identity_endpoint) && guide.includes(issuer.token_endpoint));
  const register = (type, from = origin) => {
    const options = post(JSON.stringify({ type }));
    options.headers.origin = from;
    return fetch(issuer.agent_auth.identity_endpoint, options);
  };
  assert.equal((await register("anonymous", site)).status, 403);
  assert.equal((await get("/api/session?q=1")).status, 400);
  assert.equal((await get("/agent/identity", post(" ".repeat(8193)))).status, 413);
  assert.equal((await get("/agent/identity", post("{}", "text/plain"))).status, 415);
  assert.equal((await get("/agent/identity", post("{"))).status, 400);
  assert.equal((await register("identity_assertion")).status, 400);
  const identity = await register("anonymous");
  assert.equal(identity.status, 200);
  assert.match(identity.headers.get("cache-control"), /no-store/);
  const { registration_id, identity_assertion } = await identity.json();
  assert.equal(decodeJwt(identity_assertion).aud, issuer.token_endpoint);
  const exchange = overrides => fetch(issuer.token_endpoint, post(new URLSearchParams({
    grant_type: issuer.grant_types_supported[0], assertion: identity_assertion, resource: resource.resource, ...overrides,
  }), "application/x-www-form-urlencoded"));
  const session = token => fetch(resource.resource, { headers: { authorization: "Bearer " + token } });
  assert.equal((await exchange({ grant_type: "client_credentials" })).status, 400);
  assert.equal((await session(identity_assertion)).status, 401);
  assert.equal((await exchange({ resource: "https://other.example" })).status, 400);
  assert.equal((await exchange({ resource: origin })).status, 400);
  assert.equal((await exchange({ scope: "memory:write" })).status, 400);
  assert.equal((await exchange({ assertion: identity_assertion + "invalid" })).status, 400);
  const response = await exchange({});
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  const { access_token } = await response.json();
  assert.equal(decodeJwt(access_token).aud, url);
  assert.equal(decodeJwt(access_token).iss, origin);
  assert.equal((await exchange({ assertion: access_token })).status, 400);
  const info = await session(access_token);
  assert.equal(info.status, 200);
  const grant = await info.json();
  assert.equal(grant.registration_id, registration_id);
  assert.equal(grant.scope, "session:read");
  assert.equal(grant.catalog, origin + "/api/agents");
});

describe("preview origins", { skip: !!process.env.SITE_TEST_URL }, () => {
  const preview = setupSite({ env: {
    VERCEL_ENV: "preview", VERCEL_URL: "preview.example", VERCEL_BRANCH_URL: "branch.example",
  } });
  function discovery(host) {
    return new Promise((resolve, reject) => {
      httpGet(preview.base() + "/.well-known/oauth-authorization-server", {
        headers: { host, "x-forwarded-host": "other.example" },
      }, resolve).on("error", reject);
    });
  }
  test("only the deployment and branch hosts can identify the preview issuer", async () => {
    for (const host of ["preview.example", "branch.example"]) {
      const response = await discovery(host);
      let body = "";
      for await (const chunk of response) body += chunk;
      assert.equal(response.statusCode, 200);
      assert.equal(JSON.parse(body).issuer, "https://" + host);
      assert.ok(!body.includes(site) && !body.includes("other.example"));
    }
    for (const host of ["other.example", new URL(site).host]) {
      const response = await discovery(host);
      response.resume();
      assert.equal(response.statusCode, 404);
    }
  });
});

describe("when signing is disabled", { skip: !!process.env.SITE_TEST_URL }, () => {
  const trial = "dGVzdA==";
  const publicSite = setupSite({ auth: false, env: { WEBMCP_ORIGIN_TRIAL_TOKEN: trial } });
  test("the optional trial header is limited to HTML pages", async () => {
    const header = async (path, accept = "text/html") =>
      (await publicSite(path, { headers: { accept } })).headers.get("origin-trial");
    assert.equal(await header("/"), trial);
    assert.equal(await header("/agents"), trial);
    assert.equal(await header("/", "text/markdown"), null);
    assert.equal(await header("/api/agents"), null);
    assert.equal((await get("/")).headers.get("origin-trial"), null);
  });
  test("public guides remain available without advertising a broken issuer", async () => {
    assert.equal((await publicSite("/api/agents")).status, 200);
    assert.doesNotMatch(await (await publicSite("/auth.md")).text(), /identity_endpoint/);
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/api/session",
      "/.well-known/oauth-authorization-server", "/api/session"]) {
      assert.equal((await publicSite(path)).status, 404);
    }
    assert.equal((await publicSite("/agent/identity", post('{"type":"anonymous"}'))).status, 404);
  });
});
