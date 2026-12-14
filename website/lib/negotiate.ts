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

export function preferredRepresentation(accept: string | null, available: readonly Representation[]): Representation {
  const ranges = parseAccept(accept);
  const html = htmlQuality(ranges);
  const offers: Array<{ kind: Representation; q: number; explicit: boolean }> = [
    { kind: "markdown", q: exactQuality(ranges, "text", "markdown") ?? 0, explicit: true },
    { kind: "json", q: exactQuality(ranges, "application", "json") ?? 0, explicit: true },
    { kind: "html", ...html },
  ];
  const candidates = offers.filter((offer) => offer.kind === "html" || (available.includes(offer.kind) && offer.q > 0));
  const best = candidates.reduce((winner, offer) => {
    if (offer.q !== winner.q) return offer.q > winner.q ? offer : winner;
    return offer.kind === "html" && offer.explicit ? offer : winner;
  });
  return best.q > 0 ? best.kind : "html";
}
