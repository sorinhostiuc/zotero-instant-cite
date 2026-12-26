/** A record that does not say what type of work it is, and the types sources state. */
import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ search: vi.fn(), lookup: vi.fn(), orchestrate: vi.fn(), preview: vi.fn(), find: vi.fn(), json: vi.fn() }));
vi.mock("../src/modules/api/base-client", () => ({ fetchJSON: m.json, fetchXML: vi.fn(), redactSecrets: (s: string) => s }));
vi.mock("../src/modules/api/crossref", async orig => ({ ...(await orig<any>()), lookupCrossRefDOI: m.lookup, searchCrossRef: m.search }));
vi.mock("../src/modules/api/europepmc", async orig => ({ ...(await orig<any>()) }));
vi.mock("../src/modules/preferences", async orig => ({ ...(await orig<any>()), getOpenAlexApiKey: () => "" }));
vi.mock("../src/modules/search-orchestrator", async orig => ({ ...(await orig<any>()), orchestrateSearch: m.orchestrate }));
vi.mock("../src/modules/auto-updater", async orig => ({ ...(await orig<any>()), showPreviewModal: m.preview }));
vi.mock("../src/modules/zotero-bridge", async orig => ({ ...(await orig<any>()), findExisting: m.find }));

import { searchDOAJ } from "../src/modules/api/doaj";
import { searchEuropePMC } from "../src/modules/api/europepmc";
import { searchGoogleBooks } from "../src/modules/api/google-books";
import { parseOpenAlexResults } from "../src/modules/api/openalex";
import { parsePubMedArticles } from "../src/modules/api/pubmed";
import { updateSingleItem } from "../src/modules/item-updater";
import { beginOperation } from "../src/modules/lifecycle";
import { runSingleUpdate } from "../src/modules/single-update";
import { planUpdate } from "../src/modules/update-plan";
import { addToZotero } from "../src/modules/zotero-bridge";
import { deduplicateResults } from "../src/modules/utils/deduplicator";
import { JSDOM } from "jsdom";
import { au, createItem, installFiles, installZotero, rec, resp } from "./meta-helpers";

const TITLE = "A robust study of synthetic overwriting behaviour";
const OWN = { title: TITLE, DOI: "10.7777/ow123", date: "2019", publicationTitle: "Medicina", volume: "4" };
const record = (o: Record<string, any> = {}) => rec({
  title: TITLE, authors: [au("Ionescu", "Dan")], year: 2019, doi: "10.7777/ow123",
  journal: "Lancet Oncology", volume: "99", issue: "2", ...o,
});
let library: any[];

function make(type: string, fields: Record<string, string>): any {
  const item = createItem(type, fields, [{ firstName: "Dan", lastName: "Ionescu" }], library.length + 1);
  Object.assign(item, {
    key: "K" + item.id, libraryID: 1,
    getUsedFields: () => Object.keys(item.fields).filter(f => item.fields[f]),
    clone: () => make(item.itemType, { ...item.fields }),
  });
  return item;
}
const add = (type: string, fields: Record<string, string>) => {
  const item = make(type, fields);
  library.push(item);
  m.find.mockResolvedValue(item);
  return item;
};

beforeEach(() => {
  library = [];
  installZotero(library);
  installFiles(new Map());
  (globalThis as any).Zotero.Items.getByLibraryAndKey = (_: number, key: string) => library.find(i => i.key === key) || false;
  (globalThis as any).DOMParser = new JSDOM("").window.DOMParser;
  for (const f of Object.values(m)) f.mockReset();
  m.preview.mockResolvedValue(null);
  m.search.mockResolvedValue({ results: [] });
});

describe("sources say the type they state", () => {
  it("CrossRef, PubMed, DOAJ, Europe PMC", async () => {
    const crossref = await vi.importActual<any>("../src/modules/api/crossref");
    for (const [type, expected] of [["journal-article", "journalArticle"], [undefined, undefined]]) {
      m.json.mockResolvedValue({ message: { DOI: "10.1/x", title: ["T"], type } });
      expect((await crossref.lookupCrossRefDOI("10.1/x")).results[0].statedType).toBe(expected);
    }
    const xml = "<PubmedArticleSet><PubmedArticle><PMID>1</PMID><ArticleTitle>T</ArticleTitle></PubmedArticle></PubmedArticleSet>";
    expect(parsePubMedArticles(xml)[0].statedType).toBe("journalArticle");
    m.json.mockResolvedValue({ results: [{ id: "1", bibjson: { title: "T" } }] });
    expect((await searchDOAJ({ query: "x" } as any)).results[0].statedType).toBe("journalArticle");
    m.json.mockResolvedValue({ resultList: { result: [
      { id: "1", pubType: "research-article; journal article" },
      { id: "2", pubTypeList: { pubType: ["Journal Article"] } },
      { id: "3", source: "PPR" },
      { id: "4" },
    ] } });
    expect((await searchEuropePMC({ query: "x" } as any)).results.map(r => r.statedType))
      .toEqual(["journalArticle", "journalArticle", "preprint", undefined]);
  });
  it("Google Books", async () => {
    m.json.mockResolvedValue({ items: [{ id: "1", volumeInfo: { title: "T", printType: "BOOK" } }, { id: "2", volumeInfo: { title: "T" } }] });
    expect((await searchGoogleBooks({ query: "x" } as any)).results.map(r => r.statedType)).toEqual(["book", undefined]);
  });
  it.each([
    ["article", "journal", "journalArticle"],
    ["review", "journal", "journalArticle"],
    ["article", "conference", "conferencePaper"],
    ["preprint", "repository", "preprint"],
    ["article", "repository", undefined],
    ["editorial", "journal", undefined],
    ["article", undefined, undefined],
  ])("OpenAlex %s in a %s", (type, host, expected) => {
    const work = { id: "W1", title: "T", type, primary_location: { source: host ? { type: host, display_name: "H" } : null } };
    const [got] = parseOpenAlexResults({ results: [work] });
    expect([got.statedType, got.itemType]).toEqual([expected, undefined]);
  });
  it("keeps it through merging, and adding a record does not use it", async () => {
    const [merged] = deduplicateResults([record(), record({ statedType: "conferencePaper" })]);
    expect(merged.statedType).toBe("conferencePaper");
    expect((await addToZotero(record({ statedType: "conferencePaper" }), true) as any).itemType).toBe("journalArticle");
  });
});

describe("AutoUpdate Item with a record of unknown type", () => {
  it("keeps filled venue values and the year, fills the empty ones", async () => {
    m.lookup.mockResolvedValue(resp(record({ year: 2020 })));
    const item = add("journalArticle", OWN);
    const lines = (await updateSingleItem(item)).join("\n");
    expect(item.fields).toMatchObject({ publicationTitle: "Medicina", volume: "4", date: "2019", issue: "2" });
    expect(lines).toContain("does not say what type");
    expect(lines).toContain("Lancet Oncology");
  });
  it("does not give a book a journal as publisher", async () => {
    m.lookup.mockResolvedValue(resp(record({ publisher: "Lancet Oncology" })));
    const item = add("book", { title: TITLE, DOI: "10.7777/ow123", publisher: "Penguin", date: "2019" });
    await updateSingleItem(item);
    expect(item.fields.publisher).toBe("Penguin");
    expect(item.itemType).toBe("book");
  });
  it("overwrites as before when the record states the item's type", async () => {
    m.lookup.mockResolvedValue(resp(record({ statedType: "journalArticle" })));
    const item = add("journalArticle", OWN);
    await updateSingleItem(item);
    expect(item.fields).toMatchObject({ publicationTitle: "Lancet Oncology", volume: "99" });
  });
  it.each(["conferencePaper", "preprint"])("keeps the year of a %s against a stated journal article", async type => {
    m.lookup.mockResolvedValue(resp(record({ year: 2023, statedType: "journalArticle" })));
    const item = add(type, { title: TITLE, DOI: "10.7777/ow123", date: "2019" });
    await updateSingleItem(item);
    expect(item.fields.date).toBe("2019");
  });
});

describe("AutoUpdate Library", () => {
  const plan = (item: any, type: string, paper: any) =>
    planUpdate(item, type, { paper, source: "CrossRef", matchedBy: "doi", certain: true }, true)!.changes;
  it("does not tick an overwrite from a record of unknown type, but ticks a filled gap", () => {
    const changes = plan(add("journalArticle", OWN), "journalArticle", record({ year: 2020 }));
    expect(Object.fromEntries(changes.map(c => [c.field, c.certain])))
      .toEqual({ publicationTitle: false, volume: false, date: false, issue: true });
    expect(changes.find(c => c.field === "volume")!.reason).toContain("does not say what type");
  });
  it("warns when the stated type differs", () => {
    const item = add("book", { title: TITLE, date: "2010", publisher: "Penguin" });
    const changes = plan(item, "book", record({ publisher: "Lancet Oncology", statedType: "journalArticle" }));
    for (const c of changes.filter(c => c.field !== "DOI")) expect(c.reason).toContain("record type is journalArticle");
  });
});

describe("AutoUpdate from the dialog", () => {
  const run = (paper: any) => runSingleUpdate(paper, {} as any, "silent", beginOperation(), () => undefined);
  const card = () => record({ journal: undefined, volume: undefined, issue: undefined, sources: ["Zotero"] });
  it("silent mode keeps a filled volume against a record of unknown type", async () => {
    const item = add("journalArticle", OWN);
    m.orchestrate.mockResolvedValue({ papers: [record({ journal: "Medicina" })] });
    await run(record({ journal: "Medicina", volume: "4", issue: undefined, sources: ["Zotero"] }));
    expect(item.fields).toMatchObject({ volume: "4", issue: "2" });
  });
  it("silent mode gives a journal article no proceedings title", async () => {
    const item = add("journalArticle", { title: TITLE, DOI: "10.7777/ow123", date: "2019" });
    m.orchestrate.mockResolvedValue({ papers: [record({ journal: "Proceedings of the Meeting", statedType: "conferencePaper" })] });
    await run(card());
    expect(item.fields.publicationTitle).toBeUndefined();
  });
});

describe("a DOI found by title, on a record of another type", () => {
  const conf = () => record({ doi: "10.7777/conf", statedType: "conferencePaper", volume: undefined, issue: undefined, journal: "Medicina" });
  const own = { title: TITLE, date: "2019", publicationTitle: "Medicina" };
  it("the menu does not write it", async () => {
    m.search.mockResolvedValue({ results: [conf()] });
    const item = add("journalArticle", own);
    const lines = (await updateSingleItem(item)).join("\n");
    expect(item.fields.DOI).toBeUndefined();
    expect(lines).toContain("10.7777/conf");
  });
  it("Library does not tick it", () => {
    const changes = planUpdate(add("journalArticle", own), "journalArticle",
      { paper: conf(), source: "CrossRef", matchedBy: "title", certain: true } as any, true)!.changes;
    expect(changes.find(c => c.field === "DOI")).toMatchObject({ certain: false });
  });
  it("the dialog holds it back", async () => {
    const item = add("journalArticle", own);
    m.orchestrate.mockResolvedValue({ papers: [conf()] });
    await runSingleUpdate(record({ doi: undefined, journal: "Medicina", volume: undefined, issue: undefined, sources: ["Zotero"] }),
      {} as any, "silent", beginOperation(), () => undefined);
    expect(item.fields.DOI).toBeUndefined();
  });
});

describe("a publisher held back on a book", () => {
  it("is not written through the journal row either", async () => {
    const item = add("book", { title: TITLE, date: "2019", publisher: "Pub", DOI: "10.7777/ow123" });
    m.orchestrate.mockResolvedValue({ papers: [
      record({ journal: "Pub House", volume: undefined, issue: undefined, itemType: "book" }),
      record({ journal: undefined, publisher: "Pub House", volume: undefined, issue: undefined, statedType: "journalArticle" }),
    ] });
    await runSingleUpdate(record({ journal: "Pub", volume: undefined, issue: undefined, sources: ["Zotero"] }),
      {} as any, "silent", beginOperation(), () => undefined);
    expect(item.fields.publisher).toBe("Pub");
  });
});
