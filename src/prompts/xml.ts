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
const REASONING_TAG = /^(?:think|thinking|thought|thoughts)$/i;

export function withoutReasoning(response: string): string {
  if (!REASONING_TAIL.test(response)) return response;
  return response.replace(REASONING, "").replace(REASONING_TAIL, "");
}

// Every start would search the whole rest for an end that does not come, so nothing
// after the last end is searched.
function blankOut(text: string, section: RegExp, end: string): string {
  const last = text.lastIndexOf(end);
  if (last < 0) return text;
  const to = last + end.length;
  return text.slice(0, to).replace(section, (quoted) => " ".repeat(quoted.length)) + text.slice(to);
}

export function blankComments(text: string): string {
  return blankOut(text, /<!--[\s\S]*?-->/g, "-->");
}

interface Tag {
  name: string;
  closing: boolean;
  empty: boolean;
  from: number;
  to: number;
  // The tag that closes the element which this one opens.
  closer?: Tag;
}

/** The tags in `text`, without those that a comment or a CDATA section only quotes. */
function tagsIn(text: string): Tag[] {
  const markup = blankOut(blankComments(text), /<!\[CDATA\[[\s\S]*?\]\]>/g, "]]>");
  const tags = [...markup.slice(0, markup.lastIndexOf(">") + 1).matchAll(/<(\/?)([a-zA-Z_][a-zA-Z0-9_-]*)(?=[\s/>])[^>]*>/g)].map((match): Tag => ({
    name: match[2]!, closing: match[1] === "/", empty: match[0].endsWith("/>"),
    from: match.index, to: match.index + match[0].length,
  }));
  const following = new Map<string, Tag>();
  for (const tag of [...tags].reverse()) {
    const next = following.get(tag.name);
    if (!tag.closing && !tag.empty && next?.closing) tag.closer = next;
    following.set(tag.name, tag);
  }
  return tags;
}

// A line between two blocks lists them, as in one pair per observation, when it starts
// with an item number or is a fence, an outer tag or a heading. Other text, such as "Now
// the answer:" or a heading "Final answer", starts the answer over.
const NUMBERED = /^[-*#\s]*(?!(?:draft|attempt|version|revision|take|try|option)\b)(?:[a-z]+ )?[[(#]?\d/i;
const HEADING = /^(?:`{3}[\w-]*|<[^>]*>|-{3,}|(?:#{1,6}\s|\*\*).*)$/;
const ANNOUNCEMENT_SIGNAL = /\b(?:final|correct|corrected|revised|actual|draft|example|answer|output|response|result|version|attempt)\b/i;
const ANNOUNCEMENT = /^(?!`{3}|<)\W*(?:(?:the|my|here|is|final|correct|corrected|revised|actual|draft|example|answer|output|response|result|version|attempt|xml|json|format|block|below|only|\d+)\b\W*)+$/i;
const XML_TAG_START = /<(?:[a-zA-Z_][a-zA-Z0-9_-]*(?:[\s/>]|$)|\/|!|$)/;

function startsOver(between: string): boolean {
  return between.split("\n").map((line) => line.trim())
    .some((line) => line !== "" && !NUMBERED.test(line) && (!HEADING.test(line) || (ANNOUNCEMENT.test(line) && ANNOUNCEMENT_SIGNAL.test(line))));
}

export interface AnswerBlock {
  name: string;
  content: string;
  // False when the response ended before the closing tag.
  complete: boolean;
}

/**
 * The wrapper blocks that make up a model's answer. A model can draft or quote the
 * format before it answers, so a block that comes again after other text starts the
 * answer over, and one that opens again before it was closed starts itself over. Text
 * between different blocks does not. Reasoning does not count, in a block or outside.
 * A tag inside a child element, such as a narrative that names the format, is only text,
 * and so is one that only prose follows, such as "the <facts> block is empty".
 */
export function answerBlocks(response: string, ...wrappers: string[]): AnswerBlock[] {
  let blocks: AnswerBlock[] = [];
  let replaced: AnswerBlock[] = [];
  // `kept` is the content before the reasoning that a block contains.
  let open: { name: string; kept: string; start: number } | undefined;
  let end = 0;
  // Tags before this one belong to a child element or to the reasoning.
  let skipTo = 0;
  const tags = tagsIn(response);
  let prefixEnd = 0;
  for (const tag of tags) {
    if (tag.from < prefixEnd) continue;
    if (response.slice(prefixEnd, tag.from).trim()) break;
    if (!tag.closing && REASONING_TAG.test(tag.name) && tag.closer) {
      prefixEnd = tag.closer.to;
      continue;
    }
    break;
  }
  const first = tags.find(({ name, from }) => from >= prefixEnd && wrappers.includes(name));
  const startsWithAnswer = first !== undefined && !response.slice(prefixEnd, first.from).trim();
  const close = (to: number, complete: boolean) => {
    if (!open) return;
    const content = open.kept + response.slice(open.start, to);
    // One that was cut off is empty or holds at least the start of a tag.
    if (complete || !content.trim() || XML_TAG_START.test(content)) blocks.push({ name: open.name, content, complete });
    else if (blocks.length === 0) blocks = replaced;
    replaced = [];
    open = undefined;
  };
  for (const { name, closing, empty, from, to, closer } of tags) {
    if (from < skipTo) continue;
    if (wrappers.includes(name)) {
      if (closing) {
        if (open?.name !== name) continue;
        close(from, true);
      } else {
        if (open && open.name !== name) close(from, false);
        if (!open && blocks.some((earlier) => earlier.name === name) && startsOver(response.slice(end, from))) {
          replaced = blocks;
          blocks = [];
        }
        open = { name, kept: "", start: to };
        if (empty) close(to, true);
      }
      end = to;
    } else if (!REASONING_TAG.test(name)) {
      if (open && !closing) skipTo = closer?.from ?? 0;
    } else if (!closing) {
      if (!closer) continue;
      skipTo = closer.to;
      if (open) open = { name: open.name, kept: open.kept + response.slice(open.start, from), start: closer.to };
      else if (!response.slice(end, from).trim()) end = closer.to;
    } else if (!startsWithAnswer || open || blocks.length === 0 || response.slice(to).trim()) {
      // Only the end of the reasoning arrived, so what came before was part of it. The
      // block goes on if no other one opens. A stray tag after a bare answer is ignored.
      blocks = [];
      replaced = [];
      if (open) open = { name: open.name, kept: "", start: to };
      end = to;
    }
  }
  close(response.length, false);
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
