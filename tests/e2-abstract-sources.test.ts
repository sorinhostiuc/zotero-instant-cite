import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/modules/api/base-client", () => ({ fetchJSON: vi.fn(), fetchXML: vi.fn() }));

import { fetchJSON } from "../src/modules/api/base-client";
import { lookupCrossRefDOI } from "../src/modules/api/crossref";
import { searchEuropePMC } from "../src/modules/api/europepmc";
import { fetchAbstract } from "../src/modules/api/abstract-fetch";
import { addToZotero } from "../src/modules/zotero-bridge";
import { fakeZotero } from "./helpers/fake-zotero";
import { parsePubMedArticles } from "../src/modules/api/pubmed";
import { JSDOM } from "jsdom";

const JATS = "<jats:sec><jats:title>Aim</jats:title><jats:p>p &lt; 0.05 <jats:italic>in vivo</jats:italic></jats:p></jats:sec>";

beforeEach(() => { vi.mocked(fetchJSON).mockReset(); fakeZotero(); });

describe("SEC-04 abstracts are parsed the same way everywhere", () => {
  it("parses CrossRef JATS", async () => {
    vi.mocked(fetchJSON).mockResolvedValue({ message: { DOI: "10.1/x", title: ["T"], abstract: JATS } });
    expect((await lookupCrossRefDOI("10.1/x")).results[0].abstract).toBe("Aim\np < 0.05 in vivo");
  });
  it("shows and saves a source's record as text", async () => {
    vi.mocked(fetchJSON).mockResolvedValue({ resultList: { result: [{ id: "1", title: "A title long enough",
      abstractText: "<h4>Aim</h4>p &lt; 0.05 <img src=x onerror=alert(1)><script>x()</script>" }] } });
    const [found] = (await searchEuropePMC({ query: "probe words" } as any)).results;
    expect(await fetchAbstract(found)).toBe("Aim\np < 0.05");
    const item: any = await addToZotero(found, true);
    expect(item.fields.abstractNote).toBe("Aim\np < 0.05");
  });
});

describe("CAU-01 suffixes the source states", () => {
  it("keeps a CrossRef suffix with the given name", async () => {
    vi.mocked(fetchJSON).mockResolvedValue({ message: { DOI: "10.1/x", title: ["T"], author: [{ family: "King", given: "Martin", suffix: "Jr." }] } });
    expect((await lookupCrossRefDOI("10.1/x")).results[0].authors[0]).toMatchObject({ lastName: "King", firstName: "Martin, Jr." });
  });
  it("keeps a PubMed suffix with the initials", async () => {
    const xml = "<PubmedArticleSet><PubmedArticle><PMID>1</PMID><ArticleTitle>T</ArticleTitle><AuthorList>"
      + "<Author><LastName>King</LastName><Initials>ML</Initials><Suffix>Jr</Suffix></Author></AuthorList></PubmedArticle></PubmedArticleSet>";
    (globalThis as any).DOMParser = new JSDOM("").window.DOMParser;
    expect(parsePubMedArticles(xml)[0].authors[0]).toMatchObject({ lastName: "King", firstName: "ML, Jr" });
  });
});
