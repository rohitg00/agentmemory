import { describe, expect, test } from "vitest";
import { LIST_BYTES } from "./limits.js";
import { nextPage, type Listed } from "./paging.js";

const row = (id: string, time: number, bytes = 100): Listed => ({ _id: id, _creationTime: time, bytes });
const cursorOf = (last: Listed) => ({ createdAt: last._creationTime, documentId: last._id });

function walk(rows: Listed[], limit: number, maxBytes: number): Listed[][] {
  const pages: Listed[][] = [];
  let cursor: ReturnType<typeof cursorOf> | undefined;
  for (;;) {
    const page = nextPage(rows, cursor, limit, maxBytes);
    if (page.length === 0) return pages;
    pages.push(page);
    cursor = cursorOf(page.at(-1)!);
  }
}

describe("list paging", () => {
  test("many large documents created in the same instant fill bounded pages", () => {
    // 40 documents of about 500 KiB with one creation time: 19 MiB of text.
    const rows = Array.from({ length: 40 }, (_, index) => row("doc" + String(index).padStart(2, "0"), 1_000, 500_000));
    const pages = walk(rows, 100, LIST_BYTES);
    expect(pages.map((page) => page.length)).toEqual([8, 8, 8, 8, 8]);
    for (const page of pages) {
      expect(page.reduce((sum, entry) => sum + entry.bytes, 0)).toBeLessThanOrEqual(LIST_BYTES);
    }
    const ids = pages.flat().map((entry) => entry._id);
    expect(new Set(ids).size).toBe(40);
    expect(ids).toEqual([...ids].sort().reverse());
  });

  test("a page boundary inside equal creation times loses and repeats nothing", () => {
    const rows = [row("a", 3), row("b", 2), row("c", 2), row("d", 2), row("e", 1)];
    const pages = walk([...rows].reverse(), 2, LIST_BYTES);
    expect(pages.map((page) => page.map((entry) => entry._id))).toEqual([["a", "d"], ["c", "b"], ["e"]]);
  });

  test("the limit and the byte budget both end a page, and one document always fits", () => {
    const rows = [row("a", 3, 900), row("b", 2, 900), row("c", 1, 50)];
    expect(nextPage(rows, undefined, 1, 10_000).map((entry) => entry._id)).toEqual(["a"]);
    expect(nextPage(rows, undefined, 10, 1_000).map((entry) => entry._id)).toEqual(["a"]);
    expect(nextPage(rows, undefined, 10, 10).map((entry) => entry._id)).toEqual(["a"]);
    expect(nextPage(rows, cursorOf(rows[0]), 10, 1_000).map((entry) => entry._id)).toEqual(["b", "c"]);
    expect(nextPage(rows, cursorOf(rows[2]), 10, 1_000)).toEqual([]);
  });
});
