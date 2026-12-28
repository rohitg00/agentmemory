import type { Post } from "./research";

export function headingId(text: string): string {
  return text
    .toLowerCase()
    .replace(/\[\^\d+\]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export interface TocEntry {
  id: string;
  text: string;
  children: { id: string; text: string }[];
}

export function blockIds(post: Pick<Post, "body">): Map<number, string> {
  const ids = new Map<number, string>();
  const seen = new Set(["reproduce-this", "references", "cite-this-article"]);
  let parent = "";
  post.body.forEach((b, i) => {
    if (b.kind !== "h2" && b.kind !== "h3") return;
    const slug = headingId(b.text) || "section";
    const base = b.kind === "h2" ? slug : `${parent}-${slug}`;
    if (b.kind === "h2") parent = base;
    let id = base;
    for (let n = 2; seen.has(id); n++) id = `${base}-${n}`;
    seen.add(id);
    ids.set(i, id);
  });
  return ids;
}

export function postToc(post: Pick<Post, "body" | "reproduce" | "references">): TocEntry[] {
  const ids = blockIds(post);
  const toc: TocEntry[] = [];
  post.body.forEach((b, i) => {
    const id = ids.get(i);
    if (!id || (b.kind !== "h2" && b.kind !== "h3")) return;
    if (b.kind === "h2") toc.push({ id, text: b.text, children: [] });
    else if (toc.length) toc[toc.length - 1].children.push({ id, text: b.text });
  });
  if (post.reproduce) toc.push({ id: "reproduce-this", text: "Reproduce this", children: [] });
  if (post.references.length) toc.push({ id: "references", text: "References", children: [] });
  toc.push({ id: "cite-this-article", text: "Cite this article", children: [] });
  return toc;
}
