const VALID_TAG = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;

export function escapeXmlText(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function escapeXml(s: string): string {
  return escapeXmlText(s).replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

const REASONING = /<(think|thinking|thought|thoughts)>[\s\S]*?<\/\1\s*>/gi;
// Some model templates open the reasoning block themselves, so only its end arrives.
const REASONING_TAIL = /^[\s\S]*<\/(?:think|thinking|thought|thoughts)\s*>/i;

const TAG = /<(\/?)([a-zA-Z_][a-zA-Z0-9_-]*)(?=[\s/>])[^>]*>/g;

/** The tags in `text`, without those that a comment or a CDATA section only quotes. */
function tagsIn(text: string) {
  const markup = text.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, (quoted) => " ".repeat(quoted.length));
  return [...markup.matchAll(TAG)].map((match) => ({
    name: match[2]!, closing: match[1] === "/", empty: match[0].endsWith("/>"),
    from: match.index, to: match.index + match[0].length, closedAt: 0,
  }));
}

/**
 * The response without its reasoning. A lone closing tag stays, with the text before
 * it, when it stands inside a block of one of the `wrappers`: the answer quotes it.
 */
export function withoutReasoning(response: string, ...wrappers: string[]): string {
  const text = response.replace(REASONING, "");
  const end = REASONING_TAIL.exec(text)?.[0].length ?? 0;
  if (end === 0) return text;
  const tags = tagsIn(text).filter(({ name }) => wrappers.includes(name));
  const last = tags.filter(({ from }) => from < end).at(-1);
  const next = tags.find(({ from }) => from >= end);
  const quoted = last && next && !last.closing && next.closing && last.name === next.name;
  return quoted ? text : text.slice(end);
}

export interface AnswerBlock {
  name: string;
  content: string;
  // False when the response ended before the closing tag.
  complete: boolean;
}

/**
 * The wrapper blocks that make up a model's answer. A model can draft or quote the
 * format before it answers, so a block that comes again after other text starts
 * the answer over, and one that opens again before it was closed starts itself over.
 * Text between different blocks, such as a heading, does not. A tag inside a child
 * element, such as a narrative that names the format, is only text.
 */
export function answerBlocks(response: string, ...wrappers: string[]): AnswerBlock[] {
  const text = withoutReasoning(response, ...wrappers);
  const tags = tagsIn(text);
  const following = new Map<string, (typeof tags)[number]>();
  for (const tag of [...tags].reverse()) {
    const next = following.get(tag.name);
    if (!tag.closing && !tag.empty && next?.closing) tag.closedAt = next.from;
    following.set(tag.name, tag);
  }

  let blocks: AnswerBlock[] = [];
  let open: { name: string; start: number } | undefined;
  let end = 0;
  let childEnd = 0;
  const close = (to: number, complete: boolean) => {
    if (open) blocks.push({ name: open.name, content: text.slice(open.start, to), complete });
    open = undefined;
  };
  for (const { name, closing, empty, from, to, closedAt } of tags) {
    if (open && from < childEnd) continue;
    if (!wrappers.includes(name)) {
      if (open) childEnd = closedAt;
      continue;
    }
    if (closing) {
      if (open?.name !== name) continue;
      close(from, true);
    } else {
      if (open && open.name !== name) close(from, false);
      if (!open && text.slice(end, from).trim() && blocks.some((earlier) => earlier.name === name)) blocks = [];
      open = { name, start: to };
      childEnd = 0;
      if (empty) close(to, true);
    }
    end = to;
  }
  close(text.length, false);
  return blocks;
}

/**
 * The text inside a response's answer blocks. A block cut off by the token limit
 * counts up to where it stops. A response without any wrapper is returned whole,
 * minus its reasoning.
 */
export function answerText(response: string, ...wrappers: string[]): string {
  const blocks = answerBlocks(response, ...wrappers);
  return blocks.length ? blocks.map(({ content }) => content).join("\n") : withoutReasoning(response, ...wrappers);
}

export function getXmlTag(xml: string, tag: string): string {
  if (!VALID_TAG.test(tag)) return "";
  const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return match ? match[1].trim() : "";
}

export function getXmlChildren(
  xml: string,
  parentTag: string,
  childTag: string,
): string[] {
  if (!VALID_TAG.test(parentTag) || !VALID_TAG.test(childTag)) return [];
  const parentMatch = xml.match(
    new RegExp(`<${parentTag}>([\\s\\S]*?)</${parentTag}>`),
  );
  if (!parentMatch) return [];
  const items: string[] = [];
  const re = new RegExp(`<${childTag}>([\\s\\S]*?)</${childTag}>`, "g");
  let m;
  while ((m = re.exec(parentMatch[1])) !== null) {
    items.push(m[1].trim());
  }
  return items;
}

interface XmlElement {
  name: string;
  content: string;
}

function elements(xml: string): XmlElement[] | null {
  const result: XmlElement[] = [];
  let remaining = xml.trim();
  while (remaining) {
    const match = /^<([a-z][a-z0-9_-]*)\s*(?:\/>|>([\s\S]*?)<\/\1\s*>)/.exec(remaining);
    if (!match) return null;
    result.push({ name: match[1], content: match[2] ?? "" });
    remaining = remaining.slice(match[0].length).trim();
  }
  return result;
}

export function parseXmlFields(
  xml: string,
  root: string,
  scalarNames: ReadonlySet<string>,
  listNames: Record<string, string>,
  readText: (raw: string) => string | null,
) {
  const roots = elements(xml);
  if (!roots || roots.length !== 1 || roots[0].name !== root) return null;
  const fields = elements(roots[0].content);
  if (!fields) return null;
  const seen = new Set<string>();
  const scalars: Record<string, string> = {};
  const lists: Record<string, string[]> = Object.fromEntries(Object.keys(listNames).map(name => [name, []]));
  for (const field of fields) {
    if (seen.has(field.name)) return null;
    seen.add(field.name);
    if (scalarNames.has(field.name)) {
      const text = readText(field.content);
      if (text === null) return null;
      scalars[field.name] = text;
    } else if (Object.hasOwn(listNames, field.name)) {
      const children = elements(field.content);
      if (!children) return null;
      for (const child of children) {
        if (child.name !== listNames[field.name]) return null;
        const text = readText(child.content);
        if (text === null || !text) return null;
        lists[field.name].push(text);
      }
    } else {
      return null;
    }
  }
  return { scalars, lists };
}
