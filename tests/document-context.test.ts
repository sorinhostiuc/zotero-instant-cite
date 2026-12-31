import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  citationItemFor, citedPapers, closeDocumentContext, currentDocumentContext, documentBeingRead,
  getDocumentItemIds, onDocumentContextChange, openDocumentContext, withCitedMatches,
} from "../src/modules/document-context";
import type { PaperResult } from "../src/modules/api/types";

const tick = () => new Promise(r => setTimeout(r, 0));
const URI = "http://zotero.org/users/1/items/", FAR = "http://zotero.org/users/99/items/";

const library: Record<number, any> = {};
function own(id: number, title: string, fields: Record<string, string> = {}) {
  library[id] = {
    id, itemTypeID: 1, isNote: () => false, isAttachment: () => false,
    getField: (name: string) => ({ title, date: "2020", ...fields } as any)[name] ?? "",
    getCreators: () => [{ firstName: "Ana", lastName: "Pop", creatorTypeID: 1, fieldMode: 0 }],
  };
  return { id, uris: [URI + id] };
}
const foreign = (key: string, title: string, data: Record<string, any> = {}, x: Record<string, any> = {}) => ({
  id: "sess/" + key, uris: [FAR + key], ...x,
  itemData: { id: "sess/" + key, type: "article-journal", title, author: [{ family: "Ionescu", given: "E" }], issued: { "date-parts": [[2011]] }, ...data },
});
const result = (title: string, x: Record<string, any> = {}) =>
  ({ id: "crossref:" + title, title, authors: [{ name: "E Ionescu", lastName: "Ionescu" }], year: 2011, isOpenAccess: false, sources: ["CrossRef"], ...x }) as PaperResult;

/** What Zotero gives for a document with these citations; `editing` is the index of the one being edited */
function io(citations: any[][], editing = -1, extra: Record<string, any> = {}) {
  const list = citations.map((citationItems, zoteroIndex) => ({ citationID: "c" + zoteroIndex, properties: { zoteroIndex }, citationItems }));
  const byItem: Record<string, any[]> = {};
  for (const c of list) for (const i of c.citationItems) (byItem[i.id] ??= []).push(c);
  return {
    citation: { citationID: editing >= 0 ? "c" + editing : undefined, citationItems: [] },
    allCitedDataLoadedPromise: Promise.resolve([editing, byItem]), ...extra,
  };
}
const open = async (x: any) => { openDocumentContext(x); await tick(); return currentDocumentContext(); };

let session: any;
beforeEach(() => {
  session = { _transactionUpToDate: true, data: { prefs: { fieldType: "Field" } } };
  (globalThis as any).Zotero = {
    log: vi.fn(),
    Integration: { get currentSession() { return session; } },
    Items: { get: (id: number) => library[id] ?? false, getAsync: async (ids: number[]) => ids.map(id => library[id]).filter(Boolean), loadDataTypes: vi.fn(async () => {}) },
    ItemTypes: { getName: () => "journalArticle" }, CreatorTypes: { getID: () => 1 }, Utilities: {},
    URI: { getURIItem: async (uri: string) => uri.startsWith(URI) && library[Number(uri.slice(URI.length))] || false },
    Relations: { replacedItemPredicate: "dc:replaces", getByPredicateAndObject: async () => [] },
  };
});
afterEach(() => { closeDocumentContext(); for (const id of Object.keys(library)) delete library[id as any]; });

describe("the works of a document", () => {
  it("counts the citations that name a work and remembers the last", async () => {
    const a = own(1, "Alpha", { DOI: "10.5555/a", extra: "PMID: 77" }), b = own(2, "Beta");
    const context = await open(io([[a, b], [a, { ...a, locator: "9" }], [foreign("K", "Gamma")]]));
    expect(context.status).toBe("ready");
    expect(context.works.map(w => [w.title, w.itemId, w.count, w.lastIndex])).toEqual([["Gamma", null, 1, 2], ["Alpha", 1, 2, 1], ["Beta", 2, 1, 0]]);
    expect(context.works[1]).toMatchObject({ doi: "10.5555/a", pmid: "77", year: 2020 });
    expect([...getDocumentItemIds()].sort()).toEqual([1, 2]);
  });

  it("does not count the citation being edited", async () => {
    const a = own(1, "Alpha"), b = own(2, "Beta");
    const context = await open(io([[a], [b], [a]], 1));
    expect(context.works.map(w => [w.title, w.count])).toEqual([["Alpha", 2]]);
    expect((await open(io([[a], [b], [a]], 0))).works.map(w => [w.title, w.count])).toEqual([["Alpha", 1], ["Beta", 1]]);
  });

  it("starts empty for a document without citations, after one that had some", async () => {
    await open(io([[own(1, "Alpha")]]));
    openDocumentContext(io([]));
    expect(currentDocumentContext()).toMatchObject({ status: "loading", works: [] });
    await tick();
    expect(currentDocumentContext()).toMatchObject({ status: "ready", works: [] });
    expect(getDocumentItemIds().size).toBe(0);
  });

  it("ignores the late answer of another command", async () => {
    const a = own(1, "Alpha"), b = own(2, "Beta"), slow = io([[a]]);
    let answer: () => void;
    const answered = slow.allCitedDataLoadedPromise;
    slow.allCitedDataLoadedPromise = new Promise(r => { answer = () => r(answered); });
    openDocumentContext(slow);
    await open(io([[b]]));
    answer!();
    await tick();
    expect(currentDocumentContext().works.map(w => w.title)).toEqual(["Beta"]);
    closeDocumentContext(slow);
    expect(currentDocumentContext().status).toBe("ready");
    closeDocumentContext();
    expect(currentDocumentContext().status).toBe("none");
  });

  it("says when the citations cannot be had", async () => {
    expect((await open({ citation: {} })).status).toBe("unavailable");
    expect((await open({ allCitedDataLoadedPromise: Promise.reject(new Error("no")) })).status).toBe("unavailable");
  });

  it("tells who listens, until they stop", async () => {
    const seen: string[] = [], stop = onDocumentContextChange(() => seen.push(currentDocumentContext().status));
    await open(io([]));
    closeDocumentContext();
    stop();
    await open(io([]));
    expect(seen).toEqual(["loading", "ready", "none"]);
  });
});

describe("with delayed updates", () => {
  const field = (id: string, items: any[]) => ({ getCode: () => "ITEM CSL_CITATION " + JSON.stringify({ citationID: id, citationItems: items }) });

  it("reads the document, not what Zotero remembers of it", async () => {
    const a = own(1, "Alpha"), b = own(2, "Beta");
    session._transactionUpToDate = false;
    let give: (fields: any[]) => void;
    session._doc = { getFields: vi.fn(() => new Promise(r => { give = r; })) };
    openDocumentContext(io([[a], [b]]));
    await tick();
    expect(currentDocumentContext().status).toBe("loading");
    const wait = documentBeingRead();
    expect(wait).toBeInstanceOf(Promise);
    give!([field("c1", [b]), { getCode: () => "BIBL {} CSL_BIBLIOGRAPHY" }, { getCode: () => "TEMP" }, { getCode: () => "ITEM CSL_CITATION {broken" }, field("c3", [b, foreign("K", "Gamma")])]);
    await wait;
    await tick();
    expect(documentBeingRead()).toBeNull();
    expect(session._doc.getFields).toHaveBeenCalledWith("Field");
    expect(currentDocumentContext().works.map(w => [w.title, w.itemId, w.count])).toEqual([["Beta", 2, 2], ["Gamma", null, 1]]);
  });

  it("knows the citation being edited by its id", async () => {
    session._transactionUpToDate = false;
    const a = own(1, "Alpha");
    session._doc = { getFields: async () => [field("c0", [a]), field("c1", [a])] };
    const x = io([[a]], 0);
    x.allCitedDataLoadedPromise = Promise.resolve([-1, {}]) as any;
    expect((await open(x)).works.map(w => w.count)).toEqual([1]);
  });

  it("follows an item merged into another one", async () => {
    session._transactionUpToDate = false;
    own(5, "Kept");
    (Zotero.Relations as any).getByPredicateAndObject = async (_t: string, _p: string, uri: string) => uri === URI + "4" ? [library[5]] : [];
    session._doc = { getFields: async () => [field("c0", [{ id: 4, uris: [URI + "4"] }])] };
    expect((await open(io([]))).works[0]).toMatchObject({ itemId: 5, title: "Kept" });
  });
});

describe("recognising a cited work", () => {
  it("by library item, also when the title was changed", async () => {
    const context = await open(io([[own(1, "Alpha")]]));
    expect(context.find(result("Something else", { _zoteroItemId: 1 }))?.itemId).toBe(1);
    expect(context.find(result("Alpha", { _zoteroItemId: 2 }))).toBeUndefined();
  });

  it("by DOI, PMID or ISBN, when the title fits", async () => {
    const context = await open(io([[
      foreign("D", "Sepia archive methods", { DOI: "https://doi.org/10.5555/SEPIA" }),
      foreign("P", "Quill studies in the north", { note: "PMID: 123" }),
      foreign("B", "Forensic atlas", { type: "book", ISBN: "0-306-40615-2" }),
    ]]));
    const title = (p: PaperResult) => context.find(p)?.title;
    expect(title(result("Sepia archive methods", { doi: "10.5555/sepia" }))).toBe("Sepia archive methods");
    expect(title(result("Fiscal policy and growth", { doi: "10.5555/sepia", authors: [{ name: "X Y", lastName: "Y" }] }))).toBeUndefined();
    expect(title(result("Correction to: Sepia archive methods", { doi: "10.5555/sepia" }))).toBeUndefined();
    expect(title(result("Sepia archive methods", { doi: "10.5555/other" }))).toBeUndefined();
    expect(title(result("Quill studies in the north", { pmid: "123" }))).toBe("Quill studies in the north");
    expect(title(result("Unrelated trial of aspirin", { pmid: "123" }))).toBeUndefined();
    expect(title(result("Forensic atlas", { isbn: "9780306406157", itemType: "book" }))).toBe("Forensic atlas");
    expect(title(result("Forensic atlas", { isbn: "9780306406157", itemType: "book", volume: "2" }))).toBeUndefined();
    expect(title(result("Forensic atlas", { isbn: "9780306406157", itemType: "bookSection" }))).toBeUndefined();
    expect(title(result("Forensic atlas of bones", { isbn: "9780306406157", itemType: "book" }))).toBeUndefined();
    expect(title(result("Forensic atlas", { isbn: "9780306406157", itemType: "book", authors: [{ name: "Dan Alt", lastName: "Alt" }] }))).toBeUndefined();
  });

  it("not by title alone, nor when records of different works were merged", async () => {
    const context = await open(io([[foreign("D", "Sepia archive methods", { DOI: "10.5555/sepia" })]]));
    expect(context.find(result("Sepia archive methods"))).toBeUndefined();
    expect(context.find(result("Sepia archive methods", { doi: "10.5555/sepia", conflicting: true }))).toBeUndefined();
  });
});

describe("citing a cited work again", () => {
  it("uses the data of the document for a reference no library has, without its page or prefix", async () => {
    const item = foreign("K", "Gamma ray notes", {}, { locator: "12", prefix: "see" });
    const context = await open(io([[item], [own(1, "Alpha", { DOI: "10.5555/a" })]]));
    const [paper] = withCitedMatches([], "ray gamma ionescu");
    expect(paper.title).toBe("Gamma ray notes");
    expect(citationItemFor(paper)).toEqual({ id: "sess/K", uris: [FAR + "K"], itemData: item.itemData });
    expect(citationItemFor(result("Alpha", { doi: "10.5555/a", _zoteroItemId: 9 }))).toEqual({ id: 1 });
    expect(citationItemFor(result("Other"))).toBeNull();
    library[1].deleted = true;
    expect(citationItemFor(result("Alpha", { doi: "10.5555/a", _zoteroItemId: 9 }))).toBeNull();
    // Still itself after an online record without identifiers was merged into it
    expect(context.find({ ...paper, id: "crossref:1" })?.title).toBe("Gamma ray notes");
  });

  it("offers no citation for a reference that Zotero could not store", async () => {
    await open(io([[{ id: "sess/K", itemData: { title: "Without address" } }]]));
    expect(citationItemFor(citedPapers()[0])).toBeNull();
  });

  it("lists the works, last cited first, or those with the words searched for", async () => {
    await open(io([[own(1, "Alpha")], [foreign("K", "Gamma", { DOI: "10.5555/g" })], [own(2, "Beta")]]));
    expect(citedPapers().map(p => p.title)).toEqual(["Beta", "Gamma", "Alpha"]);
    expect(citedPapers("alp").map(p => p.title)).toEqual(["Alpha"]);
    expect(citedPapers("https://doi.org/10.5555/G").map(p => p.title)).toEqual(["Gamma"]);
  });

  it("completes the results with the cited works they lack, in the order of relevance", async () => {
    await open(io([[own(1, "Alpha study")], [foreign("K", "Gamma study", { DOI: "10.5555/g" })]]));
    const online = { ...result("Gamma study", { doi: "10.5555/g" }), relevanceScore: 30 }, other = { ...result("Study"), relevanceScore: 90 };
    expect(withCitedMatches([other, online], "study").map(p => p.title)).toEqual(["Alpha study", "Study", "Gamma study"]);
    expect(withCitedMatches([other], "nothing cited")).toEqual([other]);
    expect(withCitedMatches([], "")).toEqual([]);
  });
});
