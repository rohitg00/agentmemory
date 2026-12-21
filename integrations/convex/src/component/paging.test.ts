import { describe, expect, test } from "vitest";
import { nextPage, orderKey } from "./paging.js";

const row = (id: string, time: number, bytes = 100) => ({ id, order: orderKey(time, id), bytes });
const ids = (rows: Array<{ id: string }>) => rows.map((entry) => entry.id);

describe("list order", () => {
  test("keys sort by creation time, then by document ID", () => {
    const keys = [orderKey(999.5, "b"), orderKey(1_000, "a"), orderKey(1_000, "b"), orderKey(1_000.000244, "a")];
    expect([...keys].sort()).toEqual(keys);
    // Times of different lengths still sort as numbers.
    expect(orderKey(9, "z") < orderKey(10, "a")).toBe(true);
    expect(orderKey(1_797_876_352_405.001, "k57") < orderKey(1_797_876_352_405.002, "a00")).toBe(true);
  });

  test("a page takes the newest rows, and equal creation times have a fixed order", () => {
    const rows = [row("b", 2), row("e", 1), row("a", 3), row("d", 2), row("c", 2)];
    expect(ids(nextPage(rows, 2, 10_000))).toEqual(["a", "d"]);
    expect(ids(nextPage(rows, 10, 10_000))).toEqual(["a", "d", "c", "b", "e"]);
  });

  test("the limit and the byte budget both end a page, and one document always fits", () => {
    const rows = [row("a", 3, 900), row("b", 2, 900), row("c", 1, 50)];
    expect(ids(nextPage(rows, 1, 10_000))).toEqual(["a"]);
    expect(ids(nextPage(rows, 10, 1_000))).toEqual(["a"]);
    expect(ids(nextPage(rows, 10, 10))).toEqual(["a"]);
    expect(ids(nextPage(rows.slice(1), 10, 1_000))).toEqual(["b", "c"]);
    expect(nextPage([], 10, 1_000)).toEqual([]);
  });
});
