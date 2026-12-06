export type Representation = "html" | "markdown" | "json";

interface MediaRange {
  type: string;
  subtype: string;
  q: number;
}

function parseAccept(header: string | null): MediaRange[] {
  if (!header) return [];
  return header.split(",").flatMap((part) => {
    const [range, ...params] = part.trim().split(";");
    const [type, subtype] = range.trim().toLowerCase().split("/");
    if (!type || !subtype) return [];
    const qParam = params.map((p) => p.trim()).find((p) => p.toLowerCase().startsWith("q="));
    const q = qParam ? Number(qParam.slice(2)) : 1;
    return [{ type, subtype, q: Number.isFinite(q) ? Math.min(Math.max(q, 0), 1) : 0 }];
  });
}

function exactQuality(ranges: MediaRange[], type: string, subtype: string): number | undefined {
  return ranges.find((r) => r.type === type && r.subtype === subtype)?.q;
}

function htmlQuality(ranges: MediaRange[]): { q: number; explicit: boolean } {
  const exact = exactQuality(ranges, "text", "html");
  if (exact !== undefined) return { q: exact, explicit: true };
  const fallback = ranges.find((r) => r.type === "text" && r.subtype === "*") ?? ranges.find((r) => r.type === "*" && r.subtype === "*");
  return { q: fallback?.q ?? 0, explicit: false };
}

export function preferredRepresentation(accept: string | null): Representation {
  const ranges = parseAccept(accept);
  if (ranges.length === 0) return "html";
  const html = htmlQuality(ranges);
  const markdown = exactQuality(ranges, "text", "markdown") ?? 0;
  const json = exactQuality(ranges, "application", "json") ?? 0;
  const beats = (q: number) => q > 0 && (q > html.q || (q === html.q && !html.explicit));
  if (beats(markdown) && markdown >= json) return "markdown";
  if (beats(json)) return "json";
  return "html";
}
