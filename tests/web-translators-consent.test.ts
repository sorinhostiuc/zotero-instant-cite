import { beforeEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { translateWebPage } from "../src/modules/api/web-page";

vi.mock("../src/modules/api/crossref", () => ({ lookupCrossRefDOI: vi.fn(async () => ({ results: [] })) }));

const DOI = "c159dcfe-8a53-4301-a499-30f6549c340d";
const EMBEDDED = "951c027d-74ac-47d4-a107-9c3069ab7b48";
const GENE_ONTOLOGY = "cee0cca2-e82a-4618-b6cf-16327970169d";
const SITE = "00000000-0000-4000-8000-000000000001";
const PUBMED = "3d0231ce-fd4b-478c-b1d3-840389e5b68c";
const PMC = "27ee5b2c-2a5a-4afc-a0aa-d386642d4eed";
const UPTODATE = "70dc2609-d6fd-415a-822c-a2c04293cb5a";
const NUCLEOTIDE = "5e385e77-2f51-41b4-a29b-908e23d5d3e8";
const TRB = "a1a5a46b-62e1-49ef-8874-ca07ada35c3a";
const GOODREADS = "c3ecf413-ddd6-4d98-86e2-f63054bd2cc8";
const AMAZON = "96b9f483-c44d-5784-cdad-ce21b984fe01";
const CLINICAL_KEY = "a55463ba-e403-415b-80d4-284d5f9b4b15";
const COINS = "05d07af9-105a-4572-99f6-a8e231c0daef";

let matching: string[] = [];
let body = "";
let run: string[] = [];

beforeEach(() => {
  matching = [];
  run = [];
  body = "";
  const html = () => `<html><head><title>A page</title><meta name='description' content='d'></head><body>${body}</body></html>`;
  class Web {
    private ids: string[] = [];
    setDocument() {}
    setHandler() {}
    setTranslator(t: any) { this.ids = typeof t === "string" ? [t] : t.map((x: any) => x.translatorID); }
    async getTranslators() { return matching.map(translatorID => ({ translatorID })); }
    async translate() { run.push(...this.ids); return []; }
  }
  (globalThis as any).DOMParser = new JSDOM("").window.DOMParser;
  (globalThis as any).Zotero = {
    log: () => {},
    Translate: { Web },
    HTTP: {
      wrapDocument: (d: unknown) => d,
      request: async () => ({ status: 200, responseText: html(), getResponseHeader: () => "text/html" }),
    },
  };
});

describe("web translators that call a service which may not be used", () => {
  let asked: string[][] = [];
  /** `off` sources are switched off; `yes` is the answer to any question about them. */
  const read = async (translators: string[], off: string[] = [], yes = false, url = "https://example.org/page") => {
    matching = translators;
    run = [];
    asked = [];
    const granted = new Set<string>();
    const allows = (source: string) => !off.includes(source) || granted.has(source);
    const result = await translateWebPage(url, {
      allows,
      ask: needs => {
        asked.push(needs.filter(n => !allows(n.source)).map(n => n.source));
        if (yes) for (const need of needs) granted.add(need.source);
        return yes;
      },
    });
    return { run, asked, result };
  };

  it("runs every translator by default", async () => {
    expect((await read([EMBEDDED, DOI])).run).toEqual([EMBEDDED, DOI]);
  });

  it("leaves a fallback translator out without a question", async () => {
    expect(await read([EMBEDDED, DOI], ["CrossRef"])).toMatchObject({ run: [EMBEDDED], asked: [] });
  });

  it.each([
    ["PubMed", PUBMED, "PubMed"], ["PubMed Central", PMC, "PubMed"], ["UpToDate", UPTODATE, "PubMed"],
    ["NCBI Nucleotide", NUCLEOTIDE, "PubMed"], ["Gene Ontology", GENE_ONTOLOGY, "PubMed"],
    ["TRB", TRB, "CrossRef"], ["the DOI translator", DOI, "CrossRef"],
    ["Goodreads", GOODREADS, "LoC"], ["Amazon", AMAZON, "LoC"],
  ])("asks before %s, and reads the page's own tags after a no", async (_name, id, source) => {
    expect(await read([id, EMBEDDED], [source])).toMatchObject({ run: [EMBEDDED], asked: [[source]] });
    expect(await read([id], [source])).toMatchObject({ run: [EMBEDDED], asked: [[source]] });
    expect(await read([id, EMBEDDED], [source], true)).toMatchObject({ run: [id, EMBEDDED], asked: [[source]] });
    expect(await read([id, EMBEDDED])).toMatchObject({ run: [id, EMBEDDED], asked: [] });
  });

  it("names the catalogues an ISBN lookup reaches", async () => {
    matching = [GOODREADS];
    const why: string[] = [];
    await translateWebPage("https://example.org/page", {
      allows: () => false,
      ask: needs => { why.push(...needs.map(n => n.why)); return false; },
    });
    expect(why).toHaveLength(1);
    for (const name of ["Library of Congress", "BnF", "K10plus", "WorldCat", "web.archive.org"]) {
      expect(why[0]).toContain(name);
    }
  });

  const span = (title: string) => `<span class="Z3988" title="${title.replace(/&/g, "&amp;")}"></span>`;

  const author = { lastName: "Doe", creatorType: "author" };
  const DOI_ID = "rft_id=info%3Adoi%2F10.1234%2Fabc";
  /** What Zotero's own reader (Zotero.OpenURL) makes of the tag; false when it does not know the format. */
  const reads = (item: object | false) => {
    (Zotero as any).OpenURL = {
      parseContextObject: (_tag: string, into: object) => item && Object.assign(into, structuredClone(item)),
    };
  };

  // The items below are what Zotero 10 gives for these tags
  it.each([
    ["a complete book", "rft.btitle=Bones&rft.au=A&rft.isbn=9780306406157", { title: "Bones", creators: [author], ISBN: "9780306406157" }, []],
    ["a book without authors", "rft.btitle=Bones&rft.isbn=9780306406157", { title: "Bones", ISBN: "9780306406157" }, ["LoC"]],
    ["a complete article", "rft.atitle=Bones&rft.aulast=Doe&" + DOI_ID, { title: "Bones", creators: [author], DOI: "10.1234/abc" }, []],
    ["an article by an institution", "rft.atitle=Bones&rft.aucorp=WHO&" + DOI_ID, { title: "Bones", creators: [author], DOI: "10.1234/abc" }, []],
    ["an article with only its journal named", "rft.title=J&rft.aulast=Doe&" + DOI_ID, { publicationTitle: "J", creators: [author], DOI: "10.1234/abc" }, ["CrossRef"]],
    ["a document whose book title Zotero ignores", "rft.genre=document&rft.btitle=B&rft.aulast=Doe&" + DOI_ID, { creators: [author], DOI: "10.1234/abc" }, ["CrossRef"]],
    ["a DOI given only as a urn", "rft.title=T&rft.identifier=urn%3Adoi%3A10.1234%2Fabc", { title: "T", DOI: "10.1234/abc" }, ["CrossRef"]],
    ["an ISBN given only as an identifier", "rft.title=T&rft.identifier=ISBN+9780306406157", { title: "T", ISBN: "9780306406157" }, ["LoC"]],
    ["a bare PMID", "rft_id=info%3Apmid%2F123", {}, ["PubMed"]],
    ["a tag Zotero cannot read", "rft_val_fmt=other&" + DOI_ID, false, []],
  ] as Array<[string, string, object | false, string[]]>)("asks for what COinS would look up: %s", async (_name, title, item, needs) => {
    reads(item);
    body = span(title);
    const out = await read([COINS, EMBEDDED], ["LoC", "CrossRef", "PubMed"]);
    expect(out.asked).toEqual(needs.length ? [needs] : []);
    expect(out.run).toEqual(needs.length ? [EMBEDDED] : [COINS, EMBEDDED]);
  });

  it("asks for every identifier when Zotero's reader fails", async () => {
    (Zotero as any).OpenURL = { parseContextObject: () => { throw new Error("no reader"); } };
    body = span("rft.atitle=Bones&rft.aulast=Doe&rft.identifier=urn%3Adoi%3A10.1234%2Fabc&rft.isbn=9780306406157");
    expect((await read([COINS], ["LoC", "CrossRef"])).asked).toEqual([["CrossRef", "LoC"]]);
  });

  it("asks Clinical Key for the catalogues only for a book", async () => {
    expect((await read([CLINICAL_KEY], ["LoC"])).asked).toEqual([]);
    body = '<button data-metadata-isbn="9780306406157"></button>';
    expect((await read([CLINICAL_KEY], ["LoC"])).asked).toEqual([["LoC"]]);
  });

  it("gives nothing for a redirect to a refused service's page", async () => {
    Zotero.HTTP.request = (async () => ({
      status: 200, responseText: "<html><head><title>A record</title></head></html>".padEnd(6000), responseURL: "https://pubmed.ncbi.nlm.nih.gov/1/",
      getResponseHeader: () => "text/html",
    })) as any;
    const out = await read([PUBMED], ["PubMed"]);
    expect(out).toMatchObject({ run: [], asked: [["PubMed"]] });
    expect(out.result.results).toEqual([]);
  });
});
