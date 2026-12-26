import { JSDOM } from "jsdom";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { parsePubMedArticles } from "../src/modules/api/pubmed";
import { fetchXML } from "../src/modules/api/base-client";

beforeAll(() => {
  (globalThis as any).DOMParser = new JSDOM().window.DOMParser;
});

// MedlineDate forms documented for the PubMed XML PubDate element
const article = (date: string) => `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>1</PMID><Article>
  <Journal><JournalIssue><PubDate><MedlineDate>${date}</MedlineDate></PubDate></JournalIssue></Journal>
  <ArticleTitle>T</ArticleTitle></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>`;

describe("PubMed MedlineDate", () => {
  it.each([["2000 Spring", 2000], ["1998 Dec-1999 Jan", 1998], ["Winter 2000", 2000], ["no date", 0]])(
    "reads the year of %s", (date, year) => {
      expect(parsePubMedArticles(article(date))[0].year).toBe(year);
    });
});

describe("broken XML reply", () => {
  it.each(["<PubmedArticleSet><PubmedArticle>", "<html><body>Service unavailable", ""])(
    "is an error, not an empty result (%j)", async (body) => {
      (globalThis as any).Zotero = { HTTP: { request: vi.fn(async () => ({ status: 200, responseText: body })) }, log: () => {} };
      await expect(fetchXML("https://eutils.ncbi.nlm.nih.gov/x")).rejects.toThrow(/invalid XML/);
      delete (globalThis as any).Zotero;
    });
});
