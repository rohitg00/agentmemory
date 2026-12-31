import assert from "node:assert/strict";
import { test } from "node:test";
import { setupSite } from "./discovery-server.mjs";

const channel = process.env.SITE_TEST_BROWSER;
const get = channel && setupSite();
const skip = channel ? false : "set SITE_TEST_BROWSER=chrome to run with installed Chrome";

test("WebMCP prefers document and falls back to navigator for read-only catalog tools", { skip }, async t => {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ channel });
  t.after(() => browser.close());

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
