import { describe, it, expect, vi, beforeEach } from "vitest";
import { JSDOM } from "jsdom";

vi.mock("../src/modules/api/base-client", () => ({ fetchJSON: vi.fn(), fetchXML: vi.fn(), redactSecrets: (s: string) => s }));
vi.mock("../src/modules/preferences", async actual => ({ ...await actual<object>(), getOpenAlexApiKey: () => "" }));

import { fetchJSON, fetchXML } from "../src/modules/api/base-client";
import { cleanAbstract } from "../src/utils/abstract-text";
import { clearAbstractCache, fetchAbstract } from "../src/modules/api/abstract-fetch";
import { addToZotero } from "../src/modules/zotero-bridge";
import { searchEuropePMC } from "../src/modules/api/europepmc";
import { searchDOAJ } from "../src/modules/api/doaj";
import { searchSemanticScholar } from "../src/modules/api/semantic-scholar";
import { searchGoogleBooks } from "../src/modules/api/google-books";
import { searchLoC } from "../src/modules/api/loc";
import { parseOpenAlexResults } from "../src/modules/api/openalex";
import { searchCourtListener } from "../src/modules/api/courtlistener";
import { searchECHR } from "../src/modules/api/echr";
import { translateWebPage, webpageFromMeta } from "../src/modules/api/web-page";
import { parsePubMedArticles } from "../src/modules/api/pubmed";
import { fakeZotero } from "./helpers/fake-zotero";

const RAW = "<p nowrap><i>E. coli</i> p&lt;0.05, n<5 and k>2</p>";
const TEXT = "E. coli p<0.05, n<5 and k>2";
const json = (value: unknown) => vi.mocked(fetchJSON).mockResolvedValue(value);
const first = async (search: (o: any) => Promise<any>) => (await search({ query: "probe words" })).results[0].abstract;
const paper = (extra: object) => ({ id: Math.random().toString(), title: "A title long enough", authors: [], year: 2020, isOpenAccess: false, sources: [], ...extra });

beforeEach(() => {
  vi.mocked(fetchJSON).mockReset();
  vi.mocked(fetchXML).mockReset();
  clearAbstractCache();
  fakeZotero();
  const dom = new JSDOM("");
  (globalThis as any).DOMParser = dom.window.DOMParser;
});

describe("M8 each source hands over plain text", () => {
  it("Europe PMC", async () => {
    json({ resultList: { result: [{ id: "1", title: "T", abstractText: RAW }] } });
    expect(await first(searchEuropePMC)).toBe(TEXT);
  });
  it("DOAJ", async () => {
    json({ results: [{ id: "1", bibjson: { title: "T", abstract: RAW } }] });
    expect(await first(searchDOAJ)).toBe(TEXT);
  });
  it("Semantic Scholar", async () => {
    json({ data: [{ paperId: "1", title: "T", abstract: RAW }] });
    expect(await first(searchSemanticScholar)).toBe(TEXT);
  });
  it("Google Books", async () => {
    json({ items: [{ id: "1", volumeInfo: { title: "T", description: RAW } }] });
    expect(await first(searchGoogleBooks)).toBe(TEXT);
  });
  it("Library of Congress", async () => {
    json({ results: [{ id: "1", title: "T", description: [RAW] }] });
    expect(await first(searchLoC)).toBe(TEXT);
  });
  it("OpenAlex", () => {
    const inverted = { "<i>E.": [0], "coli</i>": [1], "p&lt;0.05": [2] };
    expect(parseOpenAlexResults({ results: [{ id: "W1", title: "T", abstract_inverted_index: inverted }] })[0].abstract)
      .toBe("E. coli p<0.05");
  });
  it("CourtListener", async () => {
    (globalThis as any).Zotero.Prefs.get = () => "token"; // asked only with a token
    json({ results: [{ cluster_id: 1, caseName: "A v. B", court: "Court X", opinions: [{ snippet: "<mark>p&lt;0.05</mark> &amp; n<5" }] }] });
    expect(await first(searchCourtListener)).toBe("p<0.05 & n<5");
  });
  it("ECHR", async () => {
    json({ resultcount: 1, results: [{ columns: { itemid: "001-1", docname: "A v. B", conclusion: "Violation &amp; <i>damage</i>" } }] });
    expect(await first(searchECHR)).toBe("Violation & damage");
  });
  it("a page's own description", () => {
    const doc = new JSDOM(`<meta name="description" content="&lt;p&gt;&lt;i&gt;E. coli&lt;/i&gt; study&lt;/p&gt;">`).window.document;
    expect(webpageFromMeta(doc, "https://example.org/a").abstractNote).toBe("E. coli study");
  });
  it("a translator's record, once", async () => {
    Object.assign((globalThis as any).Zotero, {
      HTTP: {
        request: async () => ({ status: 200, responseText: "<title>Some page</title>", getResponseHeader: () => "text/html" }),
        wrapDocument: (d: unknown) => d,
      },
      Translate: {
        Web: class {
          setDocument() {}
          setTranslator() {}
          setHandler() {}
          async getTranslators() { return [{ translatorID: "site" }]; }
          async translate() { return [{ itemType: "journalArticle", title: "Some record", abstractNote: "<p><i>E. coli</i> &amp;lt;b&amp;gt;</p>" }]; }
        },
      },
    });
    const [result] = (await translateWebPage("https://example.org/a")).results;
    expect(result.abstract).toBe("E. coli &lt;b&gt;");
    expect((result as any).zoteroJSON.abstractNote).toBe("E. coli &lt;b&gt;");
  });
  it.each([
    ["Europe PMC", { resultList: { result: [{ abstractText: RAW }] } }, { doi: "10.1000/a" }],
    ["CrossRef", { message: { abstract: RAW } }, { doi: "10.1000/a" }],
    ["Semantic Scholar", { abstract: RAW }, { doi: "10.1000/a" }],
  ])("an abstract looked up at %s", async (name, answer, ids) => {
    const url = name === "Europe PMC" ? "europepmc" : name === "CrossRef" ? "crossref" : "semanticscholar";
    vi.mocked(fetchJSON).mockImplementation(async (u: string) => (u.includes(url) ? answer : {}) as any);
    expect(await fetchAbstract(paper(ids))).toBe(TEXT);
  });
  it("PubMed text is what the XML parser read: tags in it are text", async () => {
    const xml = "<PubmedArticleSet><PubmedArticle><PMID>1</PMID><ArticleTitle>T</ArticleTitle><Abstract><AbstractText>the &lt;i&gt; allele\n   in <i>vivo</i></AbstractText></Abstract></PubmedArticle></PubmedArticleSet>";
    expect(parsePubMedArticles(xml)[0].abstract).toBe("the <i> allele in vivo");
    vi.mocked(fetchXML).mockResolvedValue(new JSDOM(xml, { contentType: "text/xml" }).window.document);
    expect(await fetchAbstract(paper({ pmid: "1" }))).toBe("the <i> allele in vivo");
  });
});

describe("M8 nothing is cleaned a second time", () => {
  it("shows and saves the record's text as it is", async () => {
    const text = "genotype <i> vs a <b> c &lt;";
    expect(await fetchAbstract(paper({ abstract: text }))).toBe(text);
    const item: any = await addToZotero(paper({ abstract: text }), true);
    expect(item.fields.abstractNote).toBe(text);
  });
  it("does not depend on what was cleaned before", () => {
    cleanAbstract("&lt;i&gt;E. coli&lt;/i&gt; strain one");
    expect(cleanAbstract("<i>E. coli</i> strain one")).toBe("E. coli strain one");
  });
});
