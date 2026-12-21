// The order and the cursor of `list`. Kept apart from the database code, so
// documents with equal creation times can be tested.

export type Listed = { _id: string; _creationTime: number; bytes: number };
export type Cursor = { createdAt: number; documentId: string };

// Newest first. Documents created in the same instant share a creation time.
// Their IDs order them, so every document has one place in the list.
export function newestFirst(a: Listed, b: Listed): number {
  if (a._creationTime !== b._creationTime) return b._creationTime - a._creationTime;
  if (a._id === b._id) return 0;
  return a._id < b._id ? 1 : -1;
}

function isAfter(row: Listed, cursor: Cursor): boolean {
  if (row._creationTime !== cursor.createdAt) return row._creationTime < cursor.createdAt;
  return row._id < cursor.documentId;
}

// The rows that follow the cursor: at most `limit` of them and at most
// `maxBytes` of text. One row always fits, so a page is never empty while
// rows remain.
export function nextPage<Row extends Listed>(
  candidates: Row[],
  cursor: Cursor | undefined,
  limit: number,
  maxBytes: number,
): Row[] {
  const rows = candidates.filter((row) => !cursor || isAfter(row, cursor)).sort(newestFirst);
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
