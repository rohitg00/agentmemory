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

export function withoutReasoning(response: string): string {
  return response.replace(REASONING, "").replace(REASONING_TAIL, "");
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
 * the answer over. Text between different blocks, such as a heading, does not.
 */
export function answerBlocks(response: string, ...wrappers: string[]): AnswerBlock[] {
  const text = withoutReasoning(response);
  const names = wrappers.filter((name) => VALID_TAG.test(name)).join("|");
  const block = new RegExp(
    `<(${names})(?=[\\s/>])[^>]*?(?:/>|>([\\s\\S]*?)(?:</\\1\\s*>|$))`,
    "g",
  );
  let blocks: AnswerBlock[] = [];
  let end = 0;
  for (const match of text.matchAll(block)) {
    const name = match[1]!;
    const body = match[2] ?? "";
    // A draft that was never closed runs into the block that replaces it.
    const reopened = [...body.matchAll(new RegExp(`<${name}(?=[\\s/>])[^>]*>`, "g"))].at(-1);
    const selfClosed = match[2] === undefined || reopened?.[0].endsWith("/>") === true;
    if (text.slice(end, match.index).trim() && blocks.some((earlier) => earlier.name === name)) blocks = [];
    blocks.push({
      name,
      content: selfClosed ? "" : body.slice(reopened ? reopened.index + reopened[0].length : 0),
      complete: selfClosed || new RegExp(`</${name}\\s*>$`).test(match[0]),
    });
    end = match.index + match[0].length;
  }
  return blocks;
}

/**
 * The text inside a response's answer blocks. A block cut off by the token limit
 * counts up to where it stops. A response without any wrapper is returned whole,
 * minus its reasoning.
 */
export function answerText(response: string, ...wrappers: string[]): string {
  const blocks = answerBlocks(response, ...wrappers);
  return blocks.length ? blocks.map(({ content }) => content).join("\n") : withoutReasoning(response);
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
