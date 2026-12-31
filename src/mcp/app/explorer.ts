import { App, applyDocumentTheme } from "@modelcontextprotocol/ext-apps";
import { VERSION } from "../../version.js";
import { createExpander, expansion, filterEntries, unpack, type Entry, type Page, type View } from "./results.js";
import { categories, element, meter, metrics, neighborhood } from "./panels.js";
import { present } from "./present.js";
import { createSelection } from "./selection.js";

const tool = document.body.dataset.tool || "memory_recall";
const workspace = tool.startsWith("workspace_");
const app = new App({ name: "agentmemory", version: VERSION }, { availableDisplayModes: ["inline", "fullscreen"] });
const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const filter = get<HTMLInputElement>("filter");
const search = get<HTMLButtonElement>("search");
const results = get("results");
const message = get("message");
const notice = get("notice");
const views: View[] = ["list", "timeline", "compare", "map"];
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const timestamps = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function icon(path: string) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const shape = document.createElementNS(svg.namespaceURI, "path");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("aria-hidden", "true");
  shape.setAttribute("d", path);
  svg.append(shape);
  return svg;
}

function hostChanged() {
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  const full = ctx?.displayMode === "fullscreen";
  const expand = get<HTMLButtonElement>("expand");
  expand.hidden = !ctx?.availableDisplayModes?.includes(full ? "inline" : "fullscreen");
  expand.ariaLabel = full ? "Exit fullscreen" : "Expand to fullscreen";
  expand.onclick = async () => {
    try {
      await app.requestDisplayMode({ mode: full ? "inline" : "fullscreen" });
    } catch {
      message.textContent = "Could not switch display mode.";
    }
  };
}

function describe(entry: Entry, parent: HTMLElement, side?: number) {
  const meta = element("div", "meta");
  if (side !== undefined) meta.append(element("span", "letter", side === 0 ? "A" : "B"));
  if (entry.anchor) meta.append(element("strong", "anchor", "Anchor"));
  meta.append(element("span", "kind", entry.label));
  if (entry.time !== undefined) {
    const format = side === undefined ? timestamps : dates;
    meta.append(element("time", "", format.format(entry.time)));
  }
  if (entry.clipped) meta.append("Excerpt");
  const title = element("div", "title", entry.title);
  parent.append(meta, title);
  const progress = meter(entry);
  if (progress) parent.append(progress);
  return title;
}

function describeMatches(matches: Entry[], page: Page) {
  const { entries: { length: total }, noun = "source" } = page;
  if (!total) return page.notice || page.metrics?.length ? "" : "No results returned";
  if (total === 1 && page.noun && !page.graph) return "";
  const count = matches.length < total ? `${matches.length} of ${total}` : `${total}`;
  const times = matches.flatMap(entry => entry.time === undefined ? [] : [entry.time]);
  const range = times.length ? `   ·   ${dates.formatRange(Math.min(...times), Math.max(...times))}` : "";
  const plural = noun === "memory" ? "memories" : `${noun}s`;
  return `${count} ${total === 1 ? noun : plural}${range}`;
}

let input: Record<string, unknown> | undefined;
let currentPage: Page | undefined;
const warning = element("p", "shared");
warning.setAttribute("role", "alert");
const selection = createSelection(app, retry => {
  if (!retry) return warning.remove();
  const button = element("button", "", "Retry clearing");
  button.onclick = () => {
    button.disabled = true;
    void retry();
  };
  warning.replaceChildren("Could not clear the previous selection. Those source IDs may still be shared on your next turn. ", button);
  message.before(warning);
});

function show(page: Page) {
  currentPage = page;
  const { entries } = page;
  const args = input;
  const caps = app.getHostCapabilities();
  let view = page.initial;
  let limit = 5;
  const resetLimit = () => { limit = 5; draw(); };
  const drawMap = neighborhood(results, page, resetLimit);
  const byCategory = categories(get("groups"), entries, resetLimit);
  metrics(get("metrics"), page.metrics);
  document.body.classList.toggle("compact", entries.length <= 1 && !!page.noun);
  let selected = new Set<Entry>();
  const loading = new Set<Entry>();
  const unavailable = new Set<Entry>();
  const expand = createExpander(page);
  let saving = false;
  const open = new Set([entries.find(entry => entry.anchor) ?? entries[0]]);
  const openSources = new Set<Entry>();
  get("heading").textContent = page.heading;
  get("controls").hidden = entries.length < 2;
  search.hidden = entries.length < 2;
  search.setAttribute("aria-expanded", "false");
  get("find").hidden = true;
  filter.value = "";

  function setFilter(value?: string) {
    get("find").hidden = value === undefined;
    search.setAttribute("aria-expanded", String(value !== undefined));
    if (filter.value !== (value ?? "")) {
      filter.value = value ?? "";
      limit = 5;
      draw();
    }
    if (value === undefined) search.focus();
    else filter.select();
  }

  function pin(entry: Entry) {
    const button = element("button", "pin");
    button.dataset.index = String(entries.indexOf(entry));
    button.title = "Share only the source ID with the agent on your next turn";
    button.onclick = async () => {
      if (saving || page !== currentPage) return;
      saving = true;
      updatePins();
      const next = new Set(selected);
      if (!next.delete(entry)) next.add(entry);
      try {
        await selection.share(next, () => page === currentPage);
        if (page !== currentPage) return;
        selected = next;
        message.textContent = next.size ? `${next.size} source ${next.size === 1 ? "ID" : "IDs"} selected for your next turn.` : "";
      } catch {
        if (page === currentPage) message.textContent = "Could not change the selection. Check that this thread is still connected.";
      } finally {
        saving = false;
        if (page === currentPage) updatePins();
      }
    };
    return button;
  }

  function updatePins() {
    for (const button of results.querySelectorAll<HTMLButtonElement>(".pin")) {
      const active = selected.has(entries[Number(button.dataset.index)]);
      button.disabled = saving;
      button.setAttribute("aria-pressed", String(active));
      button.textContent = active ? "Remove" : "Use next turn";
    }
  }

  function detail(entry: Entry, parent: HTMLElement) {
    if (entry.body) parent.append(element("p", "body", entry.body));
    if (entry.files.length) {
      const files = element("div", "files");
      for (const file of entry.files) {
        const path = element(search.hidden ? "span" : "button", "file", file);
        if (!search.hidden) {
          path.title = `Find results mentioning ${file}`;
          path.onclick = () => setFilter(file);
        }
        files.append(path);
      }
      parent.append(files);
    }
    if (workspace || !entry.source) return;
    const actions = element("div", "actions");
    const trace = element("details", "trace");
    const summary = element("summary", "", "Source");
    summary.prepend(icon("M4 2h8l4 4v12H4zM12 2v5h4M7 10h6m-6 4h4"));
    const source = Object.entries(entry.source).map(([key, value]) => `${key}: ${value}`);
    if (entry.time !== undefined) source.push(timestamps.format(entry.time));
    trace.append(summary, element("code", "", source.join("\n")));
    trace.open = openSources.has(entry);
    trace.ontoggle = () => trace.open ? openSources.add(entry) : openSources.delete(entry);
    actions.append(trace);
    const request = args && expansion(entry, args);
    if (request && caps?.serverTools) {
      const button = element("button", "", unavailable.has(entry) ? "Source unavailable · Retry" : "Read full text");
      if (loading.has(entry)) {
        button.disabled = true;
        button.textContent = "Loading…";
      }
      button.onclick = async () => {
        loading.add(entry);
        button.disabled = true;
        button.textContent = "Loading…";
        try {
          const data = unpack(await app.callServerTool(request));
          if (page !== currentPage) return;
          const full = expand(entry, data);
          if (!full) throw new Error("Source unavailable");
          Object.assign(entry, full);
        } catch {
          unavailable.add(entry);
        }
        loading.delete(entry);
        if (page !== currentPage) return;
        const focus = document.activeElement === document.body && results.contains(button);
        draw();
        if (focus) results.querySelector<HTMLElement>(`[data-row="${entries.indexOf(entry)}"] :is(summary,select)`)?.focus();
      };
      actions.append(button);
    }
    if (caps?.updateModelContext?.structuredContent) actions.append(pin(entry));
    parent.append(actions);
  }

  function row(entry: Entry) {
    if (!entry.source && !entry.body && !entry.files.length) {
      const item = element("div", "record static");
      item.tabIndex = -1;
      describe(entry, item);
      return item;
    }
    const item = element("details", entry.anchor ? "record pivot" : "record");
    item.dataset.row = String(entries.indexOf(entry));
    const summary = element("summary", "");
    summary.dataset.index = String(entries.indexOf(entry) + 1).padStart(2, "0");
    describe(entry, summary);
    item.append(summary);
    detail(entry, item);
    item.open = open.has(entry);
    item.ontoggle = () => item.open ? open.add(entry) : open.delete(entry);
    return item;
  }

  const pair = entries.slice(0, 2);
  function compare(matches: Entry[]) {
    for (const side of [0, 1]) {
      if (!matches.includes(pair[side])) pair[side] = matches.find(item => item !== pair[1 - side])!;
    }
    pair.forEach((entry, side) => {
      const card = element("article", "");
      card.dataset.row = String(entries.indexOf(entry));
      const title = describe(entry, card, side);
      const choice = element("select", "");
      choice.ariaLabel = `Change source ${side === 0 ? "A" : "B"}`;
      matches.forEach((item, i) => {
        const option = new Option(`${i + 1}. ${item.title.slice(0, 100)}`, String(i));
        option.disabled = item === pair[1 - side];
        option.selected = entry === item;
        choice.add(option);
      });
      choice.onchange = () => {
        pair[side] = matches[Number(choice.value)];
        draw();
        results.querySelectorAll("select")[side].focus();
      };
      if (matches.length > 2) {
        title.classList.add("picker");
        title.append(choice);
      }
      detail(entry, card);
      results.append(card);
    });
    const swap = element("button", "swap");
    swap.ariaLabel = swap.title = "Swap sources";
    swap.append(icon("M2 6h15l-3-3m4 11H3l3 3"));
    swap.onclick = () => {
      pair.reverse();
      draw();
      results.querySelector<HTMLButtonElement>(".swap")?.focus();
    };
    results.append(swap);
    const shared = pair[0].files.filter(file => pair[1].files.includes(file));
    if (shared.length) results.append(element("p", "shared", `Files in common: ${shared.join(", ")}`));
  }

  function draw() {
    const matches = byCategory(filterEntries(entries, filter.value));
    const timed = matches.filter(item => item.time !== undefined).length;
    const unavailableViews = { list: false, compare: matches.length < 2, timeline: timed < 2, map: !matches.length };
    const current = unavailableViews[view] ? "list" : view;
    for (const name of views) {
      const button = get<HTMLButtonElement>(name);
      button.hidden = (name === "map" && !drawMap)
        || (name === "timeline" && (!!drawMap || !entries.some(entry => entry.time !== undefined)));
      button.disabled = unavailableViews[name];
      button.setAttribute("aria-pressed", String(name === current));
    }
    get("count").textContent = describeMatches(matches, page);
    if (notice.textContent !== page.notice) notice.textContent = page.notice;
    results.className = current;
    results.replaceChildren();
    let available = matches.length;
    if (entries.length && !matches.length) results.append(element("p", "empty", "No sources match this filter."));
    else if (current === "map" && drawMap) available = drawMap(matches, limit);
    else if (current === "compare") compare(matches);
    else {
      if (current === "timeline") matches.sort((a, b) => (b.time ?? -Infinity) - (a.time ?? -Infinity));
      const anchor = matches.findIndex(entry => entry.anchor);
      const visible = Math.max(limit, anchor + 1);
      results.append(...matches.slice(0, visible).map(row));
      limit = visible;
    }
    get("more").hidden = current === "compare" || limit >= available;
    updatePins();
  }

  for (const name of views) get(name).onclick = () => { view = name; draw(); };
  search.onclick = () => setFilter(get("find").hidden ? "" : undefined);
  get("clear").onclick = () => setFilter();
  filter.onkeydown = event => { if (event.key === "Escape") setFilter(); };
  filter.oninput = resetLimit;
  get("more").onclick = () => {
    const previous = limit;
    limit += 5;
    draw();
    const next = results.querySelectorAll<HTMLElement>(".record, .neighbor")[previous];
    (next?.querySelector("summary") ?? next)?.focus();
  };
  draw();
}

function reset(title: string) {
  currentPage = undefined;
  if (!workspace) void selection.reset();
  get("heading").textContent = title;
  document.body.classList.remove("compact");
  get("controls").hidden = get("more").hidden = search.hidden = get("find").hidden = true;
  for (const id of ["scope", "count", "metrics", "groups", "notice", "message", "results"]) get(id).replaceChildren();
}

app.addEventListener("hostcontextchanged", hostChanged);
app.addEventListener("toolinput", params => {
  reset("Loading result…");
  const args = params.arguments ?? {};
  const keys = ["sourceKind", "project", "agentId", "targetLayer", "cwd", "view", "query", "queryText", "anchor", "startNodeId", "label", "actionId", "sketchId", "dryRun"];
  input = workspace ? {} : Object.fromEntries(keys.filter(key => Object.hasOwn(args, key)).map(key => [key, args[key]]));
  if (typeof args.project === "string") get("scope").textContent = args.project;
});
app.addEventListener("toolresult", reply => {
  if (currentPage) reset("Loading result…");
  try {
    show(present(tool, reply, input ?? {}));
  } catch {
    reset(reply.isError ? "Request failed. See the tool response." : "Could not display this result. See the text response.");
  }
});
app.addEventListener("toolcancelled", () => reset("Request cancelled."));
app.connect().then(hostChanged).catch(() => reset("Could not connect. See the text response."));
