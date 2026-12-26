// Regressions found in the 0.6.20 code review.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";

vi.mock("../src/modules/api/base-client", async (original) => ({
  ...(await original<any>()),
  fetchJSON: vi.fn(),
}));

import { fetchJSON } from "../src/modules/api/base-client";
import { searchEuropePMC } from "../src/modules/api/europepmc";
import { parsePubMedArticles } from "../src/modules/api/pubmed";
import { searchOpenLibrary } from "../src/modules/api/open-library";
import { parseParentDescription } from "../src/modules/api/bcub";
import { deduplicateResults, titleSimilarity } from "../src/modules/utils/deduplicator";
import { authorsAgree } from "../src/modules/utils/doi";
import { detectQueryType } from "../src/modules/utils/query-detector";
import { scoreRelevance } from "../src/modules/utils/relevance";
import { isLegislativeReference, parseLegislativeReference } from "../src/modules/utils/legislative-detector";
import type { PaperResult } from "../src/modules/api/types";

beforeAll(() => {
  if (typeof globalThis.DOMParser === "undefined") {
    (globalThis as any).DOMParser = new JSDOM().window.DOMParser;
  }
});

const paper = (o: Partial<PaperResult>): PaperResult => ({
  id: "x", title: "T", authors: [], year: 2020, isOpenAccess: false, sources: ["CrossRef"], ...o,
});

describe("PubMed records", () => {
  const load = () => parsePubMedArticles(`<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>1</PMID>
    <Article><Journal><JournalIssue><Volume>372</Volume><Issue>4</Issue><PubDate><Year>2021</Year></PubDate></JournalIssue>
    <Title>BMJ</Title></Journal><ArticleTitle>A</ArticleTitle></Article></MedlineCitation>
    <PubmedData><ArticleIdList><ArticleId IdType="doi">10.1136/own</ArticleId></ArticleIdList>
    <ReferenceList><Reference><ArticleIdList><ArticleId IdType="doi">10.9999/cited</ArticleId></ArticleIdList></Reference></ReferenceList>
    </PubmedData></PubmedArticle></PubmedArticleSet>`)[0];

  it("keep the article's DOI, not that of a cited reference", () => expect(load().doi).toBe("10.1136/own"));
  it("carry volume and issue", () => expect([load().volume, load().issue]).toEqual(["372", "4"]));
});

it("reads the nested Europe PMC journal data", async () => {
  vi.mocked(fetchJSON).mockResolvedValueOnce({ resultList: { result: [{
    id: "1", title: "A", journalInfo: { volume: "372", issue: "4", journal: { title: "BMJ", issn: "0959-8138" } },
  }] } });
  const { results } = await searchEuropePMC({ query: "a" });
  expect(results[0]).toMatchObject({ journal: "BMJ", volume: "372", issue: "4", issn: "0959-8138" });
});

it("keeps the ISBN that was searched for", async () => {
  // An ISBN is now answered by its edition record first, then the search for author names.
  vi.mocked(fetchJSON).mockResolvedValueOnce({ key: "/books/k", title: "B" })
    .mockResolvedValueOnce({ docs: [{ key: "k", title: "B", isbn: ["9999999999"] }] });
  const { results } = await searchOpenLibrary({ query: "978-0-306-40615-7" });
  expect(results[0].isbn).toBe("9780306406157");
});

it("reads the volume after 'Anul'", () => {
  expect(parseParentDescription("Anul 27, nr. 8/2016")).toMatchObject({ volume: "27", issue: "8", year: 2016 });
  expect(parseParentDescription("An 27, nr. 8/2016").volume).toBe("27");
});

describe("deduplication", () => {
  it("does not equate titles in other alphabets", () => {
    expect(titleSimilarity("Судебная медицина", "Общая хирургия")).toBeLessThan(0.5);
  });
  it("keeps same-title works by other authors and separate library items", () => {
    const pop = [{ name: "Ion Pop", lastName: "Pop" }], ene = [{ name: "Ana Ene", lastName: "Ene" }];
    expect(deduplicateResults([
      paper({ title: "Medicina legala", authors: pop }), paper({ title: "Medicina legala", authors: ene }),
    ])).toHaveLength(2);
    expect(deduplicateResults([
      paper({ title: "Medicina legala", _zoteroItemId: 1 } as any), paper({ title: "Medicina legala", _zoteroItemId: 2 } as any),
    ])).toHaveLength(2);
  });
  it("compares surnames without diacritics", () => {
    expect(authorsAgree([{ lastName: "Ştefănescu" }], [{ name: "Stefanescu M" }])).toBe(true);
    expect(authorsAgree([{ lastName: "Pop" }], [{ name: "Popescu M" }])).toBe(false);
    expect(authorsAgree([], [{ name: "Popescu M" }])).toBe(true);
  });
});

it("recognises labelled identifiers", () => {
  expect(detectQueryType("doi: 10.1136/bmj.n71")).toEqual({ type: "DOI", value: "10.1136/bmj.n71" });
  expect(detectQueryType("PMID: 33782057")).toEqual({ type: "PMID", value: "33782057" });
});

it("ranks titles with or without diacritics the same", () => {
  const p = paper({ title: "Răspunderea medicală: COVID-19" });
  expect(scoreRelevance(p, "raspunderea medicala covid-19")).toBe(scoreRelevance(p, "Răspunderea medicală COVID-19"));
});

it("reads number and year of EU acts in either order", () => {
  const parse = (t: string) => parseLegislativeReference(t, isLegislativeReference(t)!);
  expect(parse("Regulation (EC) No 1907/2006 (REACH)")).toMatchObject({ codeNumber: "1907/2006", dateEnacted: "2006" });
  expect(parse("Regulation (EC) No 45/2001")).toMatchObject({ codeNumber: "45/2001", dateEnacted: "2001" });
  expect(parse("Council Regulation (EEC) No 2913/92").dateEnacted).toBe("1992");
  expect(parse("Regulation (EU) 2016/679").dateEnacted).toBe("2016");
});
