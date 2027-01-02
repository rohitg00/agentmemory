import assert from "node:assert/strict";
import { registerWorker } from "iii-sdk";

// Match both ordering and scores on the wire. Keep each corpus separate so
// document frequency and average passage length are deterministic.
export async function checkWorkspaceRanking({ rest, call }) {
  const results = {};
  const cases = [
    ["billing", ["billing ".repeat(3) + "unrelated ".repeat(50), "billing", "bills paid"], [1, 2, 0]],
    ["orch", ["orchid orchard", "orch orchid", "orchard"], [1, 2, 0]],
    ["route.ts", ["src/routes.ts", "app/src/route.ts", "route.tsx", "route.ts"], [3, 1, 2]],
    ["./src/route.ts", ["unrelated/route.ts", "app/src/route.ts", "src\\route.ts"], [2, 1]],
    ["When would the lighthouse permit likely expire?", ["Likely", "lighthouse permit expires", "permit"], [1, 2, 0]],
    ["How close to the airport would we likely be?", ["likely", "airport", "close to airport"], [2, 1]],
    ["What did she say about latency?", ["she spoke about that", "latency", "say latency"], [2, 1]],
    ["Would the network switch likely fail?", ["likely", "network switch failure", "fail"], [1, 2, 0]],
    ["What is the likely setting for the thermostat?", ["likely", "thermostat", "thermostat setting"], [2, 1, 0]],
    ["write", ["read/write", "write path", "src/other.ts"], [1, 0]],
    ["metric", ["src/write-metric.ts", "metric", "src/metric.ts"], [1, 0]],
    ["What is the missing?", ["What is the reason", "other"], [0]],
    ["k8s", ["kubernetes", "k8s"], [0, 1]],
  ];
  for (const [i, [query, notes, order]] of cases.entries()) {
    const project = "reference-rank-" + i;
    const messages = notes.map(content => ({ role: "user", content }));
    await rest("save", { project, session: "records", messages }, 201);
    const { results: hits } = await call("search", { project, query, expand: false });
    assert.deepEqual(hits.map(h => h.message), order, query);
    results[query] = hits.map(h => [h.message, Number(h.score.toFixed(6))]);
  }
  const project = "reference-group";
  for (const [session, notes] of [["long", ["billing ".repeat(4), "unrelated ".repeat(80)]], ["short", ["billing history"]]]) {
    const messages = notes.map((content, timestamp) => ({ role: "user", content, timestamp }));
    await rest("save", { project, session, messages }, 201);
  }
  for (const filters of [{ session: "short" }, { groupBy: "session" }, { groupBy: "session", until: 1 }]) {
    const { results: hits } = await call("search", { project, query: "bill", expand: false, ...filters });
    results[JSON.stringify(filters)] = hits.map(h => [h.session, h.message, Number(h.score.toFixed(6))]);
  }
  const linkProject = "reference-links";
  for (const [session, content] of [
    ["seed", "Use Zephyr for billing."],
    ["long", "Zephyr paused twice. Zephyr resumed the task. " + "unrelated ".repeat(60)],
    ["short", "Zephyr paused."],
  ]) {
    await rest("save", { project: linkProject, session, messages: [{ role: "user", content }] }, 201);
  }
  const linked = await call("search", { project: linkProject, query: "billing" });
  assert.deepEqual(linked.results.map(h => h.session), ["seed", "short", "long"]);
  assert(linked.results.slice(1).every(h => h.relation === "reference" && h.via === linked.results[0].id));
  results.links = linked.results.map(h => Number(h.score.toFixed(6)));
  const fallback = await call("search", { project: linkProject, query: "What is the billing?", session: "long", expand: false });
  assert.deepEqual(fallback.results.map(h => h.session), ["long"]);
  results.scopedFallback = Number(fallback.results[0].score.toFixed(6));
  return results;
}

// Use the same worker contract as examples/workers/python/embed.py. Deliberately
// unnormalized vectors make the ranking and validity checks deterministic.
export async function checkWorkspaceSearch(server, { rest, call }) {
  const project = "workspace-search";
  const note = (content, timestamp, role = "user") => ({ role, content, timestamp });
  const save = (session, messages, overrides) => rest("save", { project, session, messages, ...overrides }, 201);
  const find = (query, filters) => call("search", { project, query, ...filters });
  const hybrid = { ranking: "hybrid" };
  assert.deepEqual((await find("bicycle", hybrid)).results, []);
  const { id } = await save("billing", [note("Use Zephyr for billing.", 0), note("Approved.", 1, "assistant")]);
  await save("history", [note("Zephyr paused Friday.", 2), note("Zephyrous", 3)]);
  const seed = id + ".0.0";
  const { results } = await find("billing");
  assert.deepEqual(results.map(p => p.content), ["Use Zephyr for billing.", "Zephyr paused Friday.", "Approved."]);
  assert.deepEqual(results.slice(1).map(p => [p.relation, p.via]), [["reference", seed], ["neighbor", seed]]);
  assert.equal((await find("billing", { expand: false })).results.length, 1);
  assert.deepEqual((await find("billing", { exclude: [seed] })).results, []);
  assert.equal((await find("billing", { from: 0, until: 1 })).results.length, 1);
  const { results: grouped } = await find("Zephyr", { groupBy: "session", expand: false });
  assert.equal(grouped.length, 2);
  assert(grouped[0].score >= grouped[1].score);
  // One conversation has the strongest individual hit. The other has a
  // stronger whole-session match once the intervening discussion is included.
  const group = { project: "workspace-group" };
  await save("busy", [note("dawn ".repeat(4), 0), note("unrelated ".repeat(80), 1)], group);
  await save("quiet", [note("dawn timetable", 0)], group);
  const ranked = { ...group, expand: false, groupBy: "session" };
  const all = (await find("dawn", ranked)).results;
  assert.deepEqual(all.map(p => p.session), ["busy", "quiet"]);
  assert(all.every(p => Math.abs(p.score - (1 / 61 + 1 / 62)) < 1e-6));
  const early = await find("dawn", { ...ranked, until: 1 });
  assert(Math.abs(early.results[0].score - 2 / 61) < 1e-6);
  const identifier = "verifyInvoiceSignature";
  const log = "x".repeat(890) + ":" + identifier + ";end";
  await save("log", [note(log)]);
  const [match] = (await find(identifier)).results;
  assert.equal(match.start, 891);
  assert.equal(match.content, log.slice(match.start, match.end));
  const turns = ["Lane: Mina, did you choose a rollback threshold?", "Mina: I chose a rollback threshold of three errors.",
    "Lane: Why three?", "Mina: Our tests had two transient failures."];
  await save("dialogue", turns.map((text, i) => note(text, i, i % 2 ? "assistant" : "user")));
  const prompt = "What rollback threshold did Mina choose?";
  assert.equal((await find(prompt, { session: "dialogue", expand: false })).results[0].message, 0);
  assert.equal((await find(prompt, { session: "dialogue" })).results[0].message, 1);
  assert.equal((await find(prompt, { session: "dialogue", from: 0 })).results[0].message, 0);
  const language = { project: "workspace-terms" };
  const pairs = [
    ["deliveries", "delivery"], ["caching", "cached"], ["running", "run"], ["configured", "setup"],
    ["authentication", "authn"], ["dependencies", "deps"], ["kubernetes", "k8s"], ["databases", "db"],
    ["postgresql", "pg"], ["javascript", "js"], ["optimization", "optimise"], ["latency", "perf"],
    ["agent_key", "agent_key"], ["webhooks", "callback"],
  ];
  await save("terms", pairs.map(([word]) => note(word + ".")), language);
  for (const [i, [, query]] of pairs.entries()) {
    const hits = (await find(query, { ...language, expand: false })).results;
    assert.deepEqual(hits.map(hit => hit.message), [i], query);
  }
  await save("noise", [note("What is the name of the item?")], language);
  const focused = await find("What is the delivery?", { ...language, expand: false });
  assert.deepEqual(focused.results.map(hit => hit.content), ["deliveries."]);
  const worker = registerWorker(server.engineUrl, {
    namespace: server.namespace, workerName: "workspace-search-fixture", enableMetricsReporting: false, otel: { enabled: false },
  });
  const batches = [];
  let mode = "";
  try {
    worker.registerFunction("workspace::embed", ({ texts }) => {
      batches.push(texts);
      const model = mode === "swap" && texts.length > 1 ? "changed" : "fixture";
      const vector = text => ["bicycle", "Cycling routes"].includes(text) ? [3, 0] : [0, 2];
      if (mode === "empty") return { model, vectors: [] };
      if (mode === "zero") return { model, vectors: texts.map(() => [0, 0]) };
      if (mode === "short" && texts.length > 1) return { model, vectors: texts.map(() => [1]) };
      return { model, vectors: texts.map(vector) };
    });
    const { id: routes } = await save("routes", [note("Bicycle manuals", 12), note("Cycling routes", 13),
      note("Can't miss it.", 14, "assistant"), note("Excluded", 15), note("Undated")]);
    const filter = { session: "routes", from: 12, until: 16, exclude: [routes + ".3.0"] };
    assert.equal((await find("bicycle", filter)).results[0].message, 0);
    assert.equal(batches.length, 0);
    const top = await find("bicycle", { ...filter, ...hybrid, limit: 1 });
    assert.equal(top.results[0].similarity, 1);
    assert.equal(top.results[0].id, routes + ".1.0");
    assert.deepEqual(batches, [["bicycle"], ["Bicycle manuals", "Cycling routes", "Can't miss it."]]);
    assert.equal((await find("bicycle", { ...filter, ...hybrid, groupBy: "session" })).results.length, 1);
    await save("support", [note("Unrelated"), note("Cycling routes"), note("Yes", 0, "assistant"),
      note("Later"), note("Other", 1, "assistant")]);
    const support = { session: "support", ...hybrid };
    const direct = (await find("bicycle", { ...support, expand: false })).results;
    assert.equal(direct.find(p => p.content === "Yes").score, 0);
    const boosted = (await find("bicycle", support)).results;
    assert.deepEqual(boosted.filter(p => p.score > 0).map(p => p.content), ["Cycling routes", "Yes"]);
    const blocked = await find("bicycle", { ...support, exclude: [boosted[0].id] });
    assert(blocked.results.every(p => p.score === 0));
    await find("<private>avoid</private>", { ...filter, ...hybrid });
    assert(!JSON.stringify(batches).includes("avoid"));
    for (mode of ["empty", "zero", "short", "swap"]) {
      const session = "bad-" + mode;
      await save(session, [note("Some data"), note("Further data")]);
      const error = await rest("search", { project, session, ...hybrid, query: "data" }, 503);
      assert.equal(error.error, "Workspace embedding worker unavailable");
      assert.equal((await find("data", { session })).results.length, 2);
    }
    mode = "";
    await rest("forget", { project, id: routes });
    batches.length = 0;
    assert.deepEqual((await find("bicycle", { ...filter, ...hybrid })).results, []);
    assert.equal(batches.length, 0);
    await save("large", Array.from({ length: 180 }, (_, i) => note("bicycle " + i + " " + "x".repeat(850))));
    const archive = await find("bicycle", { ...hybrid, session: "large", limit: 100 });
    assert.equal(archive.results.length, 100);
    assert.deepEqual(batches.map(b => b.length), [1, 32, 32, 32, 4]);
  } finally {
    await worker.shutdown();
  }
}
