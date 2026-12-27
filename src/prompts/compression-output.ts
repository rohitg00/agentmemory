import { parseXmlFields } from "./xml.js";

const SCHEMA_TAG = /<\/?(?:observation|type|title|subtitle|narrative|importance|facts|fact|concepts|concept|files|file)\b/;

function xmlText(raw: string): string | null {
  if (SCHEMA_TAG.test(raw)) return null;
  const content = raw
    .replace(/&(?![A-Za-z][A-Za-z0-9]*;|#\d+;|#x[\da-fA-F]+;)/g, "&amp;")
    .replace(/</g, "&lt;");
  if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/.test(content)) return null;
  const entities: Record<string, string> = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  };
  let valid = true;
  const text = content.replace(/&([^;]+);/g, (_, entity: string) => {
    if (entity in entities) return entities[entity];
    const code = entity.startsWith("#x")
      ? parseInt(entity.slice(2), 16)
      : Number(entity.slice(1));
    if (!(code === 9 || code === 10 || code === 13 ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code <= 0x10ffff))) {
      valid = false;
      return "";
    }
    return String.fromCodePoint(code);
  });
  return valid && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text) ? text.trim() : null;
}

const SCALARS = new Set(["type", "title", "subtitle", "narrative", "importance"]);
const LISTS: Record<string, string> = { facts: "fact", concepts: "concept", files: "file" };

export function parseCompressionXml(response: string) {
  let xml = response.trim();
  // Reasoning is outside the observation contract, even when it quotes XML fields.
  xml = xml.replace(/^<(think|thought)>[\s\S]*?<\/\1>\s*/, "");
  const fenced = /^```(?:xml)?\s*\n([\s\S]*?)\n```$/i.exec(xml);
  if (fenced) xml = fenced[1].trim();

  const parsed = parseXmlFields(xml, "observation", SCALARS, LISTS, xmlText);
  if (!parsed) return null;
  const { scalars, lists } = parsed;
  return {
    type: scalars.type ?? "",
    title: scalars.title ?? "",
    subtitle: scalars.subtitle || undefined,
    facts: lists.facts,
    narrative: scalars.narrative ?? "",
    concepts: lists.concepts,
    files: lists.files,
    importance: /^\d+$/.test(scalars.importance ?? "") ? Number(scalars.importance) : NaN,
  };
}
