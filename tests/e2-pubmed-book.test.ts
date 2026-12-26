import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { JSDOM } from "jsdom";
import { parsePubMedArticles } from "../src/modules/api/pubmed";
import { addToZotero } from "../src/modules/zotero-bridge";
import { fakeZotero } from "./helpers/fake-zotero";

let books: ReturnType<typeof parsePubMedArticles>;
beforeAll(() => {
  globalThis.DOMParser ??= new JSDOM().window.DOMParser;
  books = parsePubMedArticles(readFileSync(join(__dirname, "fixtures/pubmed-book.xml"), "utf-8"));
});

describe("PubmedBookArticle", () => {
  it("reads a chapter as a book section of its book", () => {
    const [chapter] = books;
    expect(chapter).toMatchObject({
      pmid: "28613577", title: "Example Chapter Title", itemType: "bookSection", journal: "StatPearls",
      publisher: "StatPearls Publishing", place: "Treasure Island (FL)", year: 2026,
      url: "https://www.ncbi.nlm.nih.gov/books/NBK430685/",
    });
    expect(chapter.authors.map(a => a.lastName)).toEqual(["Doe", "Roe"]);
    expect(chapter.abstract).toBe("Introduction: First part with p < 0.05.\nFunction: Second part.");
  });
  it("reads a whole book with its editors", () => {
    expect(books[1]).toMatchObject({
      pmid: "111", title: "A Whole Report Book", itemType: "book", publisher: "National Academies Press",
      year: 2011, isbn: "9780309000000",
    });
    expect(books[1].authors).toMatchObject([{ lastName: "Ene", creatorType: "editor" }]);
  });
  it("saves the chapter with its book, publisher, address and PMID", async () => {
    fakeZotero();
    const item = (await addToZotero(books[0], true)) as any;
    expect(item.itemType).toBe("bookSection");
    expect(item.fields).toMatchObject({
      bookTitle: "StatPearls", publisher: "StatPearls Publishing", place: "Treasure Island (FL)",
      url: "https://www.ncbi.nlm.nih.gov/books/NBK430685/", extra: "PMID: 28613577",
    });
  });
});
