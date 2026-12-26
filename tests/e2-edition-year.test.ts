import { describe, expect, it, vi } from "vitest";

vi.mock("../src/modules/api/base-client", () => ({ fetchJSON: vi.fn() }));

import { fetchJSON } from "../src/modules/api/base-client";
import { searchOpenLibrary } from "../src/modules/api/open-library";
import { deduplicateResults } from "../src/modules/utils/deduplicator";

const book = (more: Record<string, unknown>) => ({
  id: "x", title: "Crime and Punishment", authors: [{ name: "Fyodor Dostoevsky" }], year: 0, sources: ["X"], ...more,
}) as any;
const work = book({ id: "ol", year: 1866, yearOfWork: true, sources: ["OpenLibrary"] });
const edition = book({ id: "gb", year: 2003, isbn: "9780140449136", publisher: "Penguin", sources: ["GoogleBooks"] });

describe("M2 the year of an edition wins over the year of the work", () => {
  it.each([["work first", [work, edition]], ["edition first", [edition, work]]])("%s", (_, list) => {
    const [merged] = deduplicateResults(list.map(p => ({ ...p })));
    expect(merged.year).toBe(2003);
    expect(merged.yearOfWork).toBeFalsy();
  });

  it("stays marked when only the work has a year", () => {
    const [merged] = deduplicateResults([{ ...edition, year: 0 }, { ...work }]);
    expect([merged.year, merged.yearOfWork]).toEqual([1866, true]);
  });
});

describe("M7 the year inside an edition's publication date", () => {
  it.each([["c1998", 1998], ["©2001, 2003", 2001], ["1998-05", 1998], ["May 98", 0], ["119980", 0]])("%s", async (date, year) => {
    vi.mocked(fetchJSON).mockResolvedValueOnce({ title: "T", publish_date: date }).mockResolvedValue({ docs: [] });
    const [result] = (await searchOpenLibrary({ query: "9780140449136" })).results;
    expect(result.year).toBe(year);
  });
});
