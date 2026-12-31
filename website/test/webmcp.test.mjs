import assert from "node:assert/strict";
import { test } from "node:test";
import { setupSite } from "./discovery-server.mjs";

const channel = process.env.SITE_TEST_BROWSER;
const get = channel && setupSite();
const skip = channel ? false : "set SITE_TEST_BROWSER=chrome to run with installed Chrome";

test("Chrome exposes native WebMCP tools or public HTTP setup guides", { skip, timeout: 30000 }, async t => {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ channel });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(get.base() + "/");
  const native = await page.evaluate(() => typeof (document.modelContext ?? navigator.modelContext)?.registerTool === "function");
  if (!native) {
    t.diagnostic("Default browser profile has no WebMCP API. Verified the HTTP fallback only.");
    const endpoints = await page.evaluate(async () => {
      const card = await (await fetch("/mcp/server-card")).json();
      const guide = await (await fetch("/api/agents/codex")).json();
      return [card.remotes[0].type, guide.agent.id];
    });
    assert.deepEqual(endpoints, ["streamable-http", "codex"]);
    return;
  }
  const session = await page.context().newCDPSession(page);
  const names = new Set();
  const registered = new Promise(resolve => session.on("WebMCP.toolsAdded", ({ tools }) => {
    for (const tool of tools) names.add(tool.name);
    if (names.has("list_agents") && names.has("get_agent_setup")) resolve();
  }));
  await session.send("WebMCP.enable");
  await registered;
});

test("WebMCP registers on the preferred host and cleans up only successful registrations", { skip }, async t => {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ channel });
  t.after(() => browser.close());

  const duplicate = await browser.newPage();
  const errors = [];
  duplicate.on("pageerror", error => errors.push(error.message));
  await duplicate.addInitScript(() => {
    window.removed = [];
    Object.defineProperty(document, "modelContext", { value: {
      registerTool({ name }) {
        if (name === "list_agents") return Promise.reject(new Error("Duplicate tool"));
        window.setupRegistered = true;
        return Promise.resolve();
      },
      unregisterTool(name) { window.removed.push(name); },
    } });
  });
  await duplicate.goto(get.base() + "/");
  await duplicate.waitForFunction(() => window.setupRegistered);
  await duplicate.locator('nav a[href="/agents"]').first().click();
  await duplicate.waitForFunction(() => window.removed?.length);
  assert.deepEqual(await duplicate.evaluate(() => window.removed), ["get_agent_setup"]);
  assert.deepEqual(errors, []);
  await duplicate.close();

  for (const host of ["document", "navigator"]) {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    await page.addInitScript(preferred => {
      window.registrations = [];
      const context = owner => ({
        registerTool(tool) { window.registrations.push({ owner, tool }); },
      });
      Object.defineProperty(document, "modelContext", { value: preferred === "document" ? context("document") : undefined });
      Object.defineProperty(navigator, "modelContext", { value: context("navigator") });
    }, host);
    await page.goto(get.base() + "/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.registrations.length >= 2);
    const tools = await page.evaluate(() => window.registrations.map(({ owner, tool }) =>
      [owner, tool.name, tool.annotations.readOnlyHint]).sort());
    assert.deepEqual(tools, [[host, "get_agent_setup", true], [host, "list_agents", true]]);

    const requests = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith("/api/")) requests.push([request.method(), path]);
    });
    const call = (name, input) => page.evaluate(({ name, input }) =>
      window.registrations.find(({ tool }) => tool.name === name).tool.execute(input), { name, input });
    for (const [name, input, path] of [
      ["list_agents", {}, "/api/agents"],
      ["get_agent_setup", { id: "codex" }, "/api/agents/codex"],
    ]) {
      const result = await call(name, input);
      assert.equal(result.content[0].type, "text");
      assert.deepEqual(JSON.parse(result.content[0].text), await (await get(path)).json());
    }
    for (const input of [{}, { id: "../codex" }, { id: "missing-agent" }]) {
      assert.equal((await call("get_agent_setup", input)).isError, true);
    }
    assert.deepEqual(requests, [["GET", "/api/agents"], ["GET", "/api/agents/codex"], ["GET", "/api/agents/missing-agent"]]);
    await page.close();
  }
});
