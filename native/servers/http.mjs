import assert from "node:assert/strict";

export function client(server, routes = new Set()) {
  async function request(method, path, body, credential = server.secret) {
    const response = await fetch(server.base + path, {
      method, signal: AbortSignal.timeout(7000),
      headers: { authorization: "Bearer " + credential, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text };
  }
  async function api(path, body, status = 200, method = body === undefined ? "GET" : "POST") {
    const result = await request(method, path, body);
    assert.equal(result.status, status, method + " " + path + ": " + result.text.slice(0, 160));
    if (status < 300) routes.add(method + " /agentmemory" + path.split("?")[0].replace(/^\/memories\/[^/]+$/, "/memories/{id}"));
    return JSON.parse(result.text);
  }
  return { api, request };
}
