// The order and the pages of `list`.

// The place of a document in a list: its creation time, then its ID.
// Documents created in the same instant share a creation time, and the ID
// gives each of them a place of its own. The keys sort as text, so an index
// on the key reads a page directly, however many documents share a time.
export function orderKey(createdAt: number, documentId: string): string {
  return createdAt.toFixed(6).padStart(22, "0") + ":" + documentId;
}

export type Listed = { order: string; bytes: number };

// The newest of the given rows: at most `limit` of them and at most
// `maxBytes` of text. One row always fits, so a page is never empty while
// rows remain.
export function nextPage<Row extends Listed>(candidates: Row[], limit: number, maxBytes: number): Row[] {
  const rows = [...candidates].sort((a, b) => (a.order === b.order ? 0 : a.order < b.order ? 1 : -1));
  const page: Row[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (page.length === limit) break;
    if (page.length > 0 && bytes + row.bytes > maxBytes) break;
    page.push(row);
    bytes += row.bytes;
  }
  return page;
}
