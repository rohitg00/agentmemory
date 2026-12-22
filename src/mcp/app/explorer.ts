import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { VERSION } from "../../version.js";
import { expandedEntry, expansion, pageFor, unpack, type Entry, type Page, type View } from "./results.js";

const app = new App({ name: "Agent Memory", version: VERSION }, { availableDisplayModes: ["inline", "fullscreen"] });
const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const filter = get<HTMLInputElement>("filter");
const results = get("results");
const message = get("message");
const views: View[] = ["list", "timeline", "compare"];
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = "") {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function hostChanged() {
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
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

function describe(entry: Entry, parent: HTMLElement) {
  const meta = element("div", "meta");
  if (entry.anchor) meta.append(element("strong", "anchor", "Anchor"));
  meta.append(element("span", "kind", entry.label));
  if (entry.time !== undefined) meta.append(element("time", "", dates.format(entry.time)));
  if (entry.clipped) meta.append("Excerpt");
  parent.append(meta, element("div", "title", entry.title));
}

let input: Record<string, unknown> | undefined;
let currentPage: Page | undefined;
let contextQueue = Promise.resolve();
let hasContext = false;

// A new tool input can arrive before the host acknowledges the previous selection.
function shareSources(entries: Set<Entry>) {
  const sources = Array.from(entries, item => item.source);
  const write = contextQueue.then(async () => {
    if (!sources.length && !hasContext) return;
    await app.updateModelContext(sources.length ? { structuredContent: { agentmemorySources: sources } } : {});
    hasContext = sources.length > 0;
  });
  contextQueue = write.catch(() => {});
  return write;
}

function show(page: Page) {
  currentPage = page;
  const { entries } = page;
  const args = input;
  const caps = app.getHostCapabilities();
  let view = page.initial;
  let limit = 5;
  let selected = new Set<Entry>();
  const loading = new Set<Entry>();
  const unavailable = new Set<Entry>();
  let saving = false;
  const open = new Set([entries.find(entry => entry.anchor) ?? entries[0]]);
  get("heading").textContent = page.heading;
  get("notice").textContent = page.notice;
  get("controls").hidden = entries.length < 2;
  filter.value = "";
  filter.hidden = entries.length < 4;

  function pin(entry: Entry) {
    const button = element("button", "pin");
    button.dataset.index = String(entries.indexOf(entry));
    button.title = "Share only the source ID with the agent on your next turn";
    button.onclick = async () => {
      if (saving) return;
      saving = true;
      updatePins();
      const next = new Set(selected);
      if (!next.delete(entry)) next.add(entry);
      try {
        await shareSources(next);
        if (page !== currentPage) return;
        selected = next;
        message.textContent = next.size ? `Source IDs for your next turn: ${next.size}` : "Selection cleared.";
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
      button.textContent = active ? "Remove from next turn" : "Use next turn";
    }
  }

  function detail(entry: Entry, parent: HTMLElement) {
    if (entry.body) parent.append(element("p", "body", entry.body));
    if (entry.files.length) parent.append(element("p", "files", entry.files.join("\n")));
    if (!entry.source) return;
    const source = Object.values(entry.source).join(" · ");
    parent.append(element("p", "source", source));
    const actions = element("div", "actions");
    const request = args && expansion(entry, args);
    if (request && caps?.serverTools) {
      const button = element("button", "", unavailable.has(entry) ? "Source unavailable · Retry" : "Read full source");
      if (loading.has(entry)) {
        button.disabled = true;
        button.textContent = "Loading…";
      }
      button.onclick = async () => {
        loading.add(entry);
        button.disabled = true;
        button.textContent = "Loading…";
        try {
          const full = expandedEntry(entry, unpack(await app.callServerTool(request)));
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
    const item = element("details", entry.anchor ? "pivot" : "");
    item.dataset.row = String(entries.indexOf(entry));
    const summary = element("summary", "");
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
      const choice = element("select", "");
      choice.ariaLabel = `Source ${side + 1}`;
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
      card.append(choice);
      describe(entry, card);
      detail(entry, card);
      results.append(card);
    });
    const shared = pair[0].files.filter(file => pair[1].files.includes(file));
    if (shared.length) results.append(element("p", "shared", `Files in common: ${shared.join(", ")}`));
  }

  function draw() {
    const term = filter.value.trim().toLowerCase();
    const matches = entries.filter(item => !term ||
      [item.title, item.label, item.body, ...item.files, ...Object.values(item.source ?? {})]
        .some(value => value.toLowerCase().includes(term)));
    const timed = matches.filter(item => item.time !== undefined).length;
    const single = matches.length < 2;
    const current = single || (view === "timeline" && timed < 2) ? "list" : view;
    for (const name of views) {
      const button = get<HTMLButtonElement>(name);
      button.hidden = name === "timeline" && !entries.some(entry => entry.time !== undefined);
      button.disabled = (name === "compare" && single) || (name === "timeline" && timed < 2);
      button.setAttribute("aria-pressed", String(name === current));
    }
    const count = `${matches.length} ${matches.length === 1 ? "result" : "results"}`;
    get("count").textContent = matches.length ? count + (current === "timeline" ? " · Newest first" : "")
      : term ? "No results match this filter." : "No results returned.";
    results.className = current;
    results.replaceChildren();
    if (current === "compare") compare(matches);
    else {
      if (current === "timeline") matches.sort((a, b) => (b.time ?? -Infinity) - (a.time ?? -Infinity));
      const anchor = matches.findIndex(entry => entry.anchor);
      const visible = Math.max(limit, anchor + 1);
      results.append(...matches.slice(0, visible).map(row));
      limit = visible;
    }
    get("more").hidden = current === "compare" || limit >= matches.length;
    updatePins();
  }

  for (const name of views) get(name).onclick = () => { view = name; draw(); };
  filter.oninput = () => { limit = 5; draw(); };
  get("more").onclick = () => {
    const previous = limit;
    limit += 5;
    draw();
    results.querySelectorAll("summary")[previous]?.focus();
  };
  draw();
}

function reset(title: string) {
  if (currentPage) {
    currentPage = undefined;
    void shareSources(new Set()).catch(() => { message.textContent = "Could not clear the previous source selection."; });
  }
  get("heading").textContent = title;
  get("controls").hidden = get("more").hidden = true;
  for (const id of ["scope", "count", "notice", "message", "results"]) get(id).replaceChildren();
}

app.addEventListener("hostcontextchanged", hostChanged);
app.addEventListener("toolinput", params => {
  input = params.arguments;
  reset("Looking up memories…");
  if (typeof input?.project === "string") get("scope").textContent = input.project;
});
app.addEventListener("toolresult", reply => {
  if (currentPage) reset("Looking up memories…");
  try {
    show(pageFor(unpack(reply), input ?? {}));
  } catch {
    reset(reply.isError ? "Memory lookup failed. See the tool response." : "Could not display this result. See the text response.");
  }
});
app.addEventListener("toolcancelled", () => reset("Memory lookup cancelled."));
app.connect().then(hostChanged).catch(() => reset("Could not connect. See the text response."));
