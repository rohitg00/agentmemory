import type { Entry, Page } from "./results.js";

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = "") {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

export function metrics(container: HTMLElement, items: Page["metrics"] = []) {
  container.replaceChildren();
  for (const { label, value } of items) {
    const tile = element("div", "");
    tile.append(element("dt", "", label), element("dd", "", value.toLocaleString()));
    container.append(tile);
  }
}

export function categories(container: HTMLElement, entries: Entry[], change: () => void) {
  container.replaceChildren();
  const counts = new Map<string, number>();
  for (const item of entries) {
    if (item.group) counts.set(item.group, (counts.get(item.group) ?? 0) + 1);
  }
  let selected = "";
  const filter = (items: Entry[]) => selected ? items.filter(item => item.group === selected) : items;
  if (counts.size < 2) return filter;
  const options: [string, number][] = [["", entries.length], ...counts];
  if (counts.size > 6 || [...counts.keys()].some(key => key.length > 24)) {
    const menu = element("select", "");
    menu.ariaLabel = "Filter by category";
    for (const [name, count] of options) menu.add(new Option(`${name || "All"} (${count})`, name));
    menu.onchange = () => { selected = menu.value; change(); };
    container.append(menu);
  } else {
    for (const [name, count] of options) {
      const button = element("button", "", name || "All");
      button.append(element("span", "", String(count)));
      button.setAttribute("aria-pressed", String(!name));
      button.onclick = () => {
        selected = name;
        for (const child of container.children) child.setAttribute("aria-pressed", String(child === button));
        change();
      };
      container.append(button);
    }
  }
  return filter;
}

export function meter(item: Entry) {
  if (!item.meter || item.meter.max <= 0) return;
  const { value, max } = item.meter;
  const track = element("span", "meter");
  const progress = element("progress", "");
  progress.max = max;
  progress.value = value;
  progress.ariaLabel = item.label;
  track.append(progress, element("span", "", `${value.toLocaleString()} / ${max.toLocaleString()}`));
  return track;
}

// The graph is a keyboard-navigable neighborhood. Only links on this result page
// are traversable. No follow-up search can extend the original query's scope.
export function neighborhood(container: HTMLElement, page: Page, redraw: () => void) {
  const graph = page.graph;
  if (!graph) return;
  const { entries } = page;
  const positions = new Map(entries.map((entry, i) => [entry, i]));
  let center = graph.focus;
  return (matches: Entry[], limit: number): number => {
    const visible = new Set(matches.map(item => positions.get(item)!));
    if (!visible.has(center)) center = positions.get(matches[0])!;
    const links = graph.links.filter(link =>
      (link.from === center || link.to === center) && visible.has(link.from) && visible.has(link.to));
    const root = element("div", "node");
    const chooser = element("select", "");
    chooser.ariaLabel = "Focus on a node";
    for (const index of visible) {
      const item = entries[index];
      chooser.add(new Option(item.title, String(index), false, index === center));
    }
    root.append(element("span", "kind", entries[center].label), chooser);
    const branches = element("div", "branches");
    container.append(root, branches);
    function focus(index: number) {
      center = index;
      redraw();
      container.querySelector("select")?.focus();
    }
    chooser.onchange = () => focus(Number(chooser.value));
    for (const link of links.slice(0, limit)) {
      const outgoing = link.from === center;
      const target = outgoing ? link.to : link.from;
      const peer = entries[target];
      const branch = element("button", "neighbor");
      branch.ariaLabel = `${entries[link.from].title} ${link.relation} ${entries[link.to].title}. Focus on ${peer.title}`;
      branch.append(
        element("span", "relation", outgoing ? `${link.relation} →` : `← ${link.relation}`),
        element("span", "peer", peer.title),
      );
      branch.onclick = () => focus(target);
      branches.append(branch);
    }
    if (!links.length) branches.append(element("p", "empty", "No visible links for this node."));
    return links.length;
  };
}
