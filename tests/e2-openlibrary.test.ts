import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/modules/api/base-client", () => ({ fetchJSON: vi.fn(), fetchXML: vi.fn() }));

import { fetchJSON } from "../src/modules/api/base-client";
import { searchOpenLibrary } from "../src/modules/api/open-library";
import { mergePaperFields } from "../src/modules/auto-updater";
import { addToZotero } from "../src/modules/zotero-bridge";
import { fakeZotero } from "./helpers/fake-zotero";

// Shapes follow the Open Library Books API (/isbn/{isbn}.json) and Search API documentation.
const EDITION = {
  key: "/books/OL1M", title: "Introduction to Algorithms", subtitle: "Third Edition",
  publishers: ["MIT Press"], publish_date: "July 31, 2009", publish_places: ["Cambridge, Mass."],
  contributors: [{ role: "Editor", name: "Ana Editor" }, { role: "Translator", name: "Ion Pop" }, { role: "Illustrator", name: "Nobody" }],
};
const SEARCH = { numFound: 1, docs: [{ key: "/works/OL1W", title: "Introduction to algorithms", author_name: ["Thomas H. Cormen"],
  first_publish_year: 1989, publisher: ["McGraw-Hill", "MIT Press"], isbn: ["9999999999999"], edition_count: 40 }] };

function answer(edition: () => unknown) {
  vi.mocked(fetchJSON).mockImplementation(async (url: string) =>
    (url.includes("/isbn/") ? edition() : SEARCH) as any);
}
beforeEach(() => { vi.mocked(fetchJSON).mockReset(); });

describe("CAU-02 an ISBN names one edition", () => {
  it("takes title, publisher, year and place from the edition", async () => {
    answer(() => EDITION);
    const [book] = (await searchOpenLibrary({ query: "978-0-262-03384-8" })).results;
    expect(book).toMatchObject({
      itemType: "book", title: "Introduction to Algorithms: Third Edition", year: 2009,
      publisher: "MIT Press", journal: "MIT Press", place: "Cambridge, Mass.", isbn: "9780262033848",
    });
    expect(book.authors).toEqual([
      { name: "Thomas H. Cormen" },
      { name: "Ana Editor", creatorType: "editor" },
      { name: "Ion Pop", creatorType: "translator" },
    ]);
  });
  it("answers nothing for an ISBN without an edition record, and does not use the work", async () => {
    answer(() => { throw new Error("HTTP GET failed with status code 404"); });
    expect((await searchOpenLibrary({ query: "9780262033848" })).results).toEqual([]);
    expect(fetchJSON).toHaveBeenCalledTimes(1);
  });
  it("reports another failure instead of passing work data as the edition", async () => {
    answer(() => { throw new Error("HTTP 503"); });
    await expect(searchOpenLibrary({ query: "9780262033848" })).rejects.toThrow("503");
  });
});

describe("CAU-02 a search without an ISBN", () => {
  it("is a book, with no ISBN or publisher of an arbitrary edition", async () => {
    vi.mocked(fetchJSON).mockResolvedValue(SEARCH);
    const [book] = (await searchOpenLibrary({ query: "introduction to algorithms" })).results;
    expect(book.itemType).toBe("book");
    expect(book.isbn).toBeUndefined();
    expect(book.journal).toBeFalsy();
    expect(book.publisher).toBeUndefined();
    expect(book.year).toBe(1989);
    const own = { ...book, year: 0 };
    expect(mergePaperFields(own, book).map(d => d.field)).not.toContain("year");
  });
  it("keeps the publisher of a work with one edition", async () => {
    vi.mocked(fetchJSON).mockResolvedValue({ docs: [{ key: "k", title: "B", publisher: ["Polirom"], first_publish_year: 2001, edition_count: 1 }] });
    expect((await searchOpenLibrary({ query: "b" })).results[0]).toMatchObject({ journal: "Polirom", publisher: "Polirom", year: 2001 });
  });
  it("saves editors as editors", async () => {
    fakeZotero();
    answer(() => EDITION);
    const [book] = (await searchOpenLibrary({ query: "9780262033848" })).results;
    const item: any = await addToZotero(book, true);
    expect(item.itemType).toBe("book");
    expect(item.fields.publisher).toBe("MIT Press");
    expect(item.creators.map((c: any) => `${c.lastName}:${c.creatorType}`)).toEqual(["Cormen:author", "Editor:editor", "Pop:translator"]);
  });
});
