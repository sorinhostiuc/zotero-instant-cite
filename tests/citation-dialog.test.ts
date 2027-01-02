// The citation dialog end to end: real page, real integration patch, fake Zotero and search.
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ papers: [] as any[], added: [] as any[], intercept: true, merge: null as any, filtersOpen: false }));

vi.mock("../src/modules/search-orchestrator", () => ({
  orchestrateSearch: vi.fn(async () => ({
    papers: state.papers, totalCount: state.papers.length, sourceCounts: {}, searchTimeMs: 1, errors: [],
  })),
  lookupIdentifiers: vi.fn(async (_kind: string, values: string[]) => new Map(values.map(v =>
    [v, { results: state.papers.filter(p => [p.pmcid, p.doi].includes(v)), failed: [] }]))),
}));
vi.mock("../src/modules/api/zotero-local", async (original) => ({ ...(await original<any>()), searchZoteroLocal: vi.fn() }));
vi.mock("../src/modules/zotero-bridge", () => ({
  addToZotero: vi.fn(async (paper: any) => { state.added.push(paper); return { id: paper._newId ?? 500 }; }),
  downloadAndOpenPDF: vi.fn(),
  openPaperOrPDF: vi.fn(),
  findExisting: vi.fn(async (paper: any) => paper._found ?? null),
  buildItem: vi.fn(async (paper: any) => ({ draft: paper.title })),
}));
vi.mock("../src/modules/auto-updater", () => ({
  findAndMergeUpdates: vi.fn(), applyAutoUpdates: vi.fn(), showPreviewModal: vi.fn(),
}));
vi.mock("../src/modules/dedup-dialog", () => ({ openMergeDialog: vi.fn((_doc: any, opts: any) => { state.merge = opts; }) }));
vi.mock("../src/modules/preferences", async (original) => ({
  ...(await original<any>()),
  isInterceptCitations: () => state.intercept,
  getPref: (name: string) => (name === "sources" ? "" : name === "filtersOpen" ? state.filtersOpen : 1),
  setPref: (name: string, value: any) => { if (name === "filtersOpen") state.filtersOpen = value; },
  getDisabledSources: () => [],
  setDisabledSources: vi.fn(),
  getDefaultSort: () => "relevance",
  getDefaultSortDir: () => "desc",
  isLocalSearchEnabled: () => true,
  getMaxResults: () => 100,
  getAutoUpdateMode: () => "silent",
  getSearchDialogWindowSize: () => ({ width: 1050, height: 800 }),
}));

import { orchestrateSearch } from "../src/modules/search-orchestrator";
import { searchZoteroLocal } from "../src/modules/api/zotero-local";
import { addToZotero } from "../src/modules/zotero-bridge";
import { openSearchDialog, prepareSearchDialogForPendingCitation } from "../src/modules/search-dialog";
import * as searchDialog from "../src/modules/search-dialog";
import { patchCitationDialog, unpatchCitationDialog } from "../src/modules/integration-patch";
import { __resetPersistentDialogWindowForTests, getPersistentDialogWindow, openFreshDialogWindow } from "../src/modules/dialog-window-manager";

const PAGE = readFileSync("addon/chrome/content/instantcite.xhtml", "utf8").replace(/<link[^>]*>/g, "");
const URL_8 = "chrome://zotero/content/integration/citationDialog.xhtml";
const tick = (ms = 15) => new Promise(r => setTimeout(r, ms));
let windows: any[] = [];
let native: any;

function makeWindow() {
  const { window } = new JSDOM(PAGE, { contentType: "application/xhtml+xml", url: "http://localhost/instantcite.xhtml" });
  const win = window as any;
  let closed = false;
  Object.defineProperty(win, "closed", { get: () => closed });
  win.focus = vi.fn();
  win.resizeTo = vi.fn();
  // Like Gecko, closing fires unload; the page itself stays readable for the assertions.
  win.close = vi.fn(() => { if (!closed) { closed = true; win.dispatchEvent(new win.Event("unload")); } });
  windows.push(win);
  return win;
}

function libraryItem(id: number, title: string) {
  const fields: Record<string, string> = { title, date: "2020", publicationTitle: "Journal " + id, DOI: "10.1/" + id };
  return {
    id, itemType: "journalArticle",
    getField: (f: string) => fields[f] ?? "",
    getCreators: () => [{ firstName: "Ana", lastName: "Pop" + id, creatorTypeID: 1, fieldMode: 0 }],
  };
}

const library: Record<string, any> = { 1: libraryItem(1, "First"), 2: libraryItem(2, "Second"), 3: libraryItem(3, "Third") };

function makeIO(items: any[], extra: any = {}) {
  let done: () => void;
  const promise = new Promise<void>(r => { done = r; });
  const io: any = { citation: { citationItems: items, properties: { unsorted: true } }, sortable: true, promise, accept: vi.fn(() => done()), ...extra };
  if (!("cancel" in extra)) io.cancel = vi.fn(() => { io.citation.citationItems = []; io.accept(); });
  return io;
}

async function open(items: any[], extra: any = {}) {
  const io = makeIO(items, extra);
  const shown = (Zotero as any).Integration.displayDialog(URL_8, "", io, "citation");
  await tick();
  const win = windows[windows.length - 1];
  win.dispatchEvent(new win.Event("load"));
  await tick();
  return { io, shown, win, doc: win.document as Document };
}

const cite = async (doc: Document) => { (doc.getElementById("add-cite-btn") as any).click(); await tick(); };
const cards = (doc: Document) => [...doc.querySelectorAll(".existing-item-card")] as HTMLElement[];
const box = (card: Element) => card.querySelector(".result-checkbox") as HTMLInputElement;
/** Ticks a result; the only one of a search is ticked already */
const choose = (card: Element) => { if (!box(card).checked) box(card).click(); };
const rows = (doc: Document) => [...doc.querySelectorAll(".citation-detail-row")] as HTMLElement[];
function type(input: Element | null, value: string, event = "input") {
  (input as HTMLInputElement).value = value;
  input!.dispatchEvent(new (input!.ownerDocument.defaultView as any).Event(event, { bubbles: true }));
}
async function search(doc: Document, papers: any[], text = "query") {
  state.papers = papers.map(p => ({ authors: [], year: 2020, isOpenAccess: false, sources: ["CrossRef"], ...p }));
  (doc.getElementById("search-input") as HTMLInputElement).value = text;
  (doc.getElementById("search-btn") as any).click();
  await tick();
  return [...doc.querySelectorAll("#results-container .result-card")] as HTMLElement[];
}
const key = (target: any, k: string, ctrlKey = false) => {
  const view = target.ownerDocument?.defaultView ?? target;
  target.dispatchEvent(new view.KeyboardEvent("keydown", { key: k, ctrlKey, bubbles: true, cancelable: true }));
};

const embedded = (n: string) => ({
  id: "sess1/" + n, uris: ["http://zotero.org/users/9/items/" + n],
  itemData: { id: "sess1/" + n, type: "article-journal", title: "External " + n, author: [{ family: "Ionescu", given: "E" }], issued: { "date-parts": [[2011]] } },
});
const clone = (v: any) => JSON.parse(JSON.stringify(v));

beforeEach(() => {
  windows = []; state.filtersOpen = false; state.papers = []; state.added = []; state.intercept = true; state.merge = null;
  native = vi.fn(async () => {});
  function Interface() {}
  Interface.prototype.addCitation = vi.fn(async () => {});
  (globalThis as any).Zotero = {
    log: vi.fn(),
    launchURL: vi.fn(),
    getMainWindow: () => ({ openDialog: makeWindow, document: { getElementById: () => null } }),
    Items: { get: (id: any) => { if (id === "boom") throw new Error("not loaded"); return library[id] ?? false; } },
    Libraries: { userLibraryID: 1 },
    CreatorTypes: { getID: () => 1 },
    Integration: { displayDialog: native, Interface, currentWindow: false },
  };
  patchCitationDialog();
});
afterEach(async () => {
  for (const w of windows) if (!w.closed) w.close();
  await tick(1);
  unpatchCitationDialog();
  __resetPersistentDialogWindowForTests();
});

describe("The result that was obviously meant", () => {
  const A = { id: "crossref:a", title: "Alpha", doi: "10.1234/abc" }, B = { id: "crossref:b", title: "Beta", doi: "10.1234/abcd" };
  const count = (doc: Document) => doc.getElementById("selection-count")!.textContent;
  async function find(doc: Document, query: string, papers: any[], extra: any = {}) {
    vi.mocked(orchestrateSearch).mockImplementationOnce(async () => ({ papers: papers.map(p => ({ authors: [], year: 2020, isOpenAccess: false, sources: ["CrossRef"], ...p })),
      totalCount: papers.length, sourceCounts: {}, searchTimeMs: 1, errors: [], ...extra }) as any);
    (doc.getElementById("search-input") as any).value = query;
    (doc.getElementById("search-btn") as any).click();
    await tick();
    return [...doc.querySelectorAll("#results-container .result-card")].filter(c => box(c).checked && c.classList.contains("selected")).map(c => c.querySelector(".result-title")!.textContent);
  }
  async function typed(doc: Document, query: string, papers: any[]) {
    vi.mocked(searchZoteroLocal).mockResolvedValueOnce({ results: papers.map(p => ({ authors: [], year: 2020, isOpenAccess: false, sources: ["Zotero"], ...p })), searchTimeMs: 1 } as any);
    type(doc.getElementById("search-input"), query);
    await tick(540);
  }

  it("is the only one found, and can be cited at once", async () => {
    const { doc, io } = await open([]);
    expect(await find(doc, "alpha", [A])).toEqual(["Alpha"]);
    expect(count(doc)).toBe("1 selected");
    await cite(doc);
    expect(io.citation.citationItems.map((i: any) => i.id)).toEqual([500]);
  });

  it("is the one with exactly the DOI searched for, in any spelling", async () => {
    const { doc } = await open([]);
    expect(await find(doc, "https://doi.org/10.1234/ABC", [B, A])).toEqual(["Alpha"]);
  });

  it("is added to what was selected before", async () => {
    const { doc } = await open([]);
    await find(doc, "10.1234/abc", [A]);
    expect(await find(doc, "10.9999/other", [{ ...B, doi: "10.9999/other" }])).toEqual(["Beta"]);
    expect(count(doc)).toBe("2 selected");
  });

  it("is not guessed among several, nor after a DOI that was not found", async () => {
    const { doc } = await open([]);
    expect(await find(doc, "alpha", [A, B])).toEqual([]);
    expect(await find(doc, "10.1234/zzz", [A], { doiFallback: true })).toEqual([]);
    expect(await find(doc, "alpha", [])).toEqual([]);
    expect(count(doc)).toBe("0 selected");
  });

  it("is not cited twice when the citation holds it already", async () => {
    const { doc } = await open([{ id: 1 }]);
    expect(await find(doc, "10.1/1", [{ id: "zotero-local:1", title: "First", doi: "10.1/1", _zoteroItemId: 1 }])).toEqual([]);
    expect(count(doc)).toBe("1 selected");
  });

  it("stays off when the user unticks it and only filters the list", async () => {
    const { doc } = await open([]);
    await find(doc, "alpha", [A]);
    box(doc.querySelector("#results-container .result-card")!).click();
    doc.getElementById("oa-filter")!.dispatchEvent(new (doc.defaultView as any).Event("change"));
    expect(count(doc)).toBe("0 selected");
  });

  it("while typing: a DOI in the library, given up when the DOI goes on; never a single title match", async () => {
    const { doc } = await open([]);
    const lib = (p: any, id: number) => ({ ...p, id: "zotero-local:" + id, _zoteroItemId: id });
    await typed(doc, "alph", [lib(A, 1)]);
    expect(count(doc)).toBe("0 selected");
    await typed(doc, "10.1234/abc", [lib(A, 1), lib(B, 2)]);
    expect(count(doc)).toBe("1 selected");
    await typed(doc, "10.1234/abcd", [lib(B, 2)]);
    expect(count(doc)).toBe("1 selected");
    expect(rows(doc).map(r => r.textContent)).toEqual([expect.stringContaining("Beta")]);
    type(doc.getElementById("search-input"), "");
    await typed(doc, "10.1234/abc", [lib(A, 1)]); // another DOI: both are wanted
    expect(count(doc)).toBe("2 selected");
  });
});

describe("An automatic choice the user did not want", () => {
  const A = { id: "zotero-local:1", title: "Alpha", doi: "10.1234/ab", _zoteroItemId: 1 }, B = { id: "zotero-local:2", title: "Beta", doi: "10.1234/abc", _zoteroItemId: 2 };
  const full = (p: any) => ({ authors: [], year: 2020, isOpenAccess: false, sources: ["Zotero"], ...p });
  const answer = (papers: any[]) => ({ papers: papers.map(full), totalCount: papers.length, sourceCounts: {}, searchTimeMs: 1, errors: [] }) as any;
  const chosen = (doc: Document) => doc.getElementById("citation-details-panel")!.style.display === "none" ? [] : rows(doc).map(r => r.querySelector(".citation-detail-title")!.textContent);
  const press = (doc: Document) => (doc.getElementById("search-btn") as any).click();
  async function go(doc: Document, query: string, papers: any[]) {
    vi.mocked(orchestrateSearch).mockResolvedValueOnce(answer(papers));
    type(doc.getElementById("search-input"), query); press(doc); await tick();
  }
  function hold() {
    let release: any;
    vi.mocked(orchestrateSearch).mockImplementationOnce(() => new Promise(r => { release = r; }));
    return async (papers: any[]) => { release(answer(papers)); await tick(); };
  }

  it("a co-author's reference already in the citation is not added again", async () => {
    const item: any = clone(embedded("X")); item.itemData.DOI = "10.1234/ab";
    const { doc } = await open([item]);
    await go(doc, "10.1234/ab", [A]);
    expect(rows(doc)).toHaveLength(1);
  });

  it("goes when the DOI is typed on while its card is off the screen", async () => {
    const { doc } = await open([]);
    await go(doc, "10.1234/ab", [A]);
    expect(chosen(doc)).toEqual(["Alpha"]);
    const release = hold(); press(doc);
    type(doc.getElementById("search-input"), "10.1234/abc");
    expect(chosen(doc)).toEqual([]);
    await release([A]);
    expect(chosen(doc)).toEqual([]);
  });

  it("goes when the DOI is corrected, stays when another one is searched for", async () => {
    const { doc } = await open([]);
    await go(doc, "10.1234/ab", [A]);
    for (const t of ["10.1234/a", "10.1234/ac"]) type(doc.getElementById("search-input"), t);
    await go(doc, "10.1234/ac", [{ ...B, doi: "10.1234/ac" }]);
    expect(chosen(doc)).toEqual(["Beta"]);
    await go(doc, "10.9999/other", [{ id: "o", title: "Other", doi: "10.9999/other" }]);
    expect(chosen(doc)).toEqual(["Beta", "Other"]);
  });

  it("goes when a text search is refined, stays for a search about something else or once it has a page", async () => {
    const { doc } = await open([]);
    await go(doc, "sepsis", [A]);
    await go(doc, "sepsis biofilm", [B]);
    expect(chosen(doc)).toEqual(["Beta"]);
    await go(doc, "forensic autopsy", [A]);
    expect(chosen(doc)).toEqual(["Beta", "Alpha"]);
    type(rows(doc)[1].querySelector(".locator-input"), "12");
    await go(doc, "forensic autopsy law", [{ id: "c", title: "Gamma" }]);
    expect(chosen(doc)).toEqual(["Beta", "Alpha", "Gamma"]);
  });

  it("keeps a page when the next link contains its address, and replaces it when the link is corrected", async () => {
    const page = (url: string, title = "Ghid") => ({ id: "web:" + url, title, url, itemType: "webpage" });
    const { doc } = await open([]);
    const [a, b, c] = ["https://site.ro/ghid", "https://site.ro/ghid/2", "https://site.ro"];
    for (const link of [a, b, c]) {
      (doc.getElementById("search-input") as any).value = "";
      type(doc.getElementById("search-input"), "");
      await go(doc, link, [page(link)]);
    }
    expect(chosen(doc)).toEqual(["Ghid", "Ghid", "Ghid"]);
    type(doc.getElementById("search-input"), c + "/x");
    expect(chosen(doc)).toEqual(["Ghid", "Ghid"]);
  });

  it("leaves the user in the field being typed in", async () => {
    const { doc } = await open([{ id: 1 }]);
    const release = hold(); (doc.getElementById("search-input") as any).value = "beta"; press(doc);
    const field = rows(doc)[0].querySelector(".locator-input") as HTMLInputElement;
    field.focus(); type(field, "12"); field.setSelectionRange(1, 1);
    await release([{ id: "b", title: "Beta" }]);
    expect(rows(doc)).toHaveLength(2);
    const now = rows(doc)[0].querySelector(".locator-input") as HTMLInputElement;
    expect(doc.activeElement).toBe(now);
    expect([now.value, now.selectionStart]).toEqual(["12", 1]);
  });

  it("is not made after the user unticked it, for one result among filtered ones, or for another DOI", async () => {
    const { doc } = await open([]);
    await go(doc, "alpha", [A]);
    const release = hold(); press(doc);
    // Partial results are on screen while the search runs
    vi.mocked(orchestrateSearch).mock.calls.at(-1)![1]!({ ...answer([A]), pending: ["PubMed"] } as any);
    box(doc.querySelector("#results-container .result-card")!).click();
    await release([A]);
    expect(chosen(doc)).toEqual([]);
    (doc.getElementById("year-from") as any).value = "2020";
    await go(doc, "beta", [B, { id: "old", title: "Old", year: 1990 }]);
    expect(chosen(doc)).toEqual([]);
    (doc.getElementById("adv-author") as any).value = "Pop";
    await go(doc, "10.7777/none", [B]);
    expect(chosen(doc)).toEqual([]);
  });

  /** One change as the browser reports it: over the whole text, or in a part of it */
  function enter(doc: Document, id: string, value: string, how: "all" | "part", inputType = "") {
    const input = doc.getElementById(id) as HTMLInputElement, E = (doc.defaultView as any).InputEvent;
    input.setSelectionRange(how === "all" ? 0 : input.value.length, input.value.length);
    input.dispatchEvent(new E("beforeinput", { bubbles: true, inputType }));
    input.value = value;
    input.dispatchEvent(new E("input", { bubbles: true }));
  }

  it.each(["search-input", "adv-identifier"])("goes when an identifier is corrected in the middle, stays when a neighbour is pasted: %s", async (field) => {
    const { doc } = await open([]);
    const run = async (papers: any[]) => { vi.mocked(orchestrateSearch).mockResolvedValueOnce(answer(papers)); press(doc); await tick(); };
    const at = (n: string, id: string) => ({ id, title: id, doi: "10.5555/" + n });
    enter(doc, field, "10.5555/1932", "all"); await run([at("1932", "wrong")]);
    expect(chosen(doc)).toEqual(["wrong"]);
    enter(doc, field, "10.5555/132", "part"); await run([at("132", "right")]);
    expect(chosen(doc)).toEqual(["right"]);
    enter(doc, field, "10.5555/132a", "part"); await run([at("132a", "longer")]);
    expect(chosen(doc)).toEqual(["longer"]);
    enter(doc, field, "10.5555/132a_1", "all"); await run([at("132a_1", "chapter")]);
    expect(chosen(doc)).toEqual(["longer", "chapter"]);
    enter(doc, field, "10.5555/133", "all"); await run([at("133", "neighbour")]);
    expect(chosen(doc)).toEqual(["longer", "chapter", "neighbour"]);
    enter(doc, field, "", "part");
    enter(doc, field, "10.5555/1330", "all"); await run([at("1330", "third")]);
    expect(chosen(doc)).toEqual(["longer", "chapter", "neighbour", "third"]);
  });

  it("goes when the paste is undone, though its text is still selected", async () => {
    const { doc } = await open([]);
    const run = async (n: string) => { vi.mocked(orchestrateSearch).mockResolvedValueOnce(answer([{ id: n, title: n, doi: "10.5555/" + n }])); press(doc); await tick(); };
    enter(doc, "search-input", "10.5555/n1", "all"); await run("n1");
    enter(doc, "search-input", "10.5555/n2", "all", "insertFromPaste"); await run("n2");
    expect(chosen(doc)).toEqual(["n1", "n2"]);
    enter(doc, "search-input", "10.5555/n1", "all", "historyUndo"); await run("n1");
    expect(chosen(doc)).toEqual(["n1"]);
  });

  it("is not made when the identifier changed while its search ran", async () => {
    const { doc } = await open([]);
    enter(doc, "adv-identifier", "10.1234/ab", "all");
    const release = hold(); press(doc);
    enter(doc, "adv-identifier", "10.1234/abc", "part");
    await release([A]);
    expect(chosen(doc)).toEqual([]);
    vi.mocked(orchestrateSearch).mockResolvedValueOnce(answer([B])); press(doc); await tick();
    expect(chosen(doc)).toEqual(["Beta"]);
  });

  it("goes when a PMID is corrected", async () => {
    const { doc } = await open([]);
    await go(doc, "31234567", [{ id: "a", title: "Wrong", pmid: "31234567" }]);
    for (const t of ["3123456", "31234568"]) enter(doc, "search-input", t, "part");
    await go(doc, "31234568", [{ id: "b", title: "Right", pmid: "31234568" }]);
    expect(chosen(doc)).toEqual(["Right"]);
  });

  it("stays once it is what a merge left", async () => {
    const { doc } = await open([]);
    await go(doc, "alpha", [A]);
    const found = await search(doc, [B, { id: "x", title: "Other" }]);
    choose(found[0]);
    (doc.getElementById("merge-btn") as any).click(); await tick();
    state.merge.onMerged(library[1]); await tick();
    expect(rows(doc)).toHaveLength(1);
    await go(doc, "alpha other", [{ id: "y", title: "Y" }, { id: "z", title: "Z" }]);
    expect(chosen(doc)).toEqual(["Alpha"]);
  });

  it("compares every ISBN of a book, but not the ISBN of chapters with their own DOIs", async () => {
    const item: any = clone(embedded("X")); item.itemData.ISBN = "978-0-306-40615-7 0-306-40615-2";
    const { doc } = await open([item]);
    await go(doc, "0306406152", [{ id: "ol", title: "Book", isbn: "9780306406157", itemType: "book" }]);
    expect(rows(doc)).toHaveLength(1);
    const chapter = (n: number) => ({ id: "c" + n, title: "Chapter " + n, doi: "10.5555/ch" + n, isbn: "9783161484100" });
    await go(doc, "10.5555/ch1", [chapter(1)]);
    enter(doc, "search-input", "", "part");
    await go(doc, "10.5555/ch2", [chapter(2)]);
    expect(chosen(doc).slice(1)).toEqual(["Chapter 1", "Chapter 2"]);
  });

  it("is not made for a reference unticked in the citation during the search", async () => {
    const { doc } = await open([{ id: 1 }]);
    type(doc.getElementById("search-input"), "10.1/1");
    const release = hold(); press(doc);
    box(cards(doc)[0]).click();
    await release([{ id: "zotero-local:1", title: "First", doi: "10.1/1", _zoteroItemId: 1 }]);
    expect(chosen(doc)).toEqual([]);
  });

  it("is not made for a book ticked under another result id", async () => {
    const { doc } = await open([]);
    const [first] = await search(doc, [{ id: "bcub:1", title: "Book", isbn: "978-3-16-148410-0" }, { id: "x", title: "Other" }]);
    box(first).click();
    await go(doc, "9783161484100", [{ id: "ol:1", title: "Book", isbn: "9783161484100", itemType: "book" }]);
    expect(chosen(doc)).toEqual(["Book"]);
  });

  it("is not a guess when a source failed; an exact identifier is still ticked", async () => {
    const { doc } = await open([]);
    const failed = { errors: [{ source: "PubMed", error: "HTTP 503" }] };
    const run = async (q: string, p: any) => {
      vi.mocked(orchestrateSearch).mockResolvedValueOnce({ ...answer([p]), ...failed });
      type(doc.getElementById("search-input"), q); press(doc); await tick();
    };
    await run("alpha", A);
    expect(chosen(doc)).toEqual([]);
    expect(doc.getElementById("results-count")!.textContent).toMatch(/^Incomplete search \(PubMed: server error 503\) \u2014 1 result in/);
    await run("10.1234/ab", A);
    expect(chosen(doc)).toEqual(["Alpha"]);
  });

  it("is exactly the PMID, ISBN or linked DOI searched for, never a chapter for its book", async () => {
    const { doc } = await open([]);
    const isbn = "9783161484100", book = { id: "b", title: "Handbook", isbn: "978-3-16-148410-0", itemType: "book" };
    const chapter = { id: "c", title: "A chapter", isbn, itemType: "bookSection" };
    await go(doc, "31234567", [{ id: "p", title: "Near", pmid: "312345678" }]);
    await go(doc, isbn, [chapter]);
    await go(doc, isbn, [{ ...book, isbn: "9780306406157" }]);
    await go(doc, isbn, [{ ...book }, { ...book, id: "b2", title: "Something else entirely" }]);
    await go(doc, "10.1234/ab", [{ ...A, conflicting: true }]);
    await go(doc, "10.1234/ab", [{ ...A, itemType: "book" }, { ...A, id: "c2", _zoteroItemId: 9, itemType: "bookSection" }]);
    await go(doc, "https://doi.org/10.1234/ab", [B]);
    expect(chosen(doc)).toEqual([]);
    await go(doc, isbn, [chapter, book]);
    expect(chosen(doc)).toEqual(["Handbook"]);
    await go(doc, "https://pubmed.ncbi.nlm.nih.gov/31234567/", [{ id: "p2", title: "Exact", pmid: "31234567" }]);
    expect(chosen(doc)).toEqual(["Handbook", "Exact"]);
  });

  it("every selected reference is listed and can be removed, whichever search found it", async () => {
    const { doc, io } = await open([{ id: 1, locator: "4" }]);
    await go(doc, "10.1234/abc", [{ ...B, doi: "10.1234/abc" }]);
    await go(doc, "10.9999/other", [{ id: "o", title: "Other", doi: "10.9999/other" }]);
    expect(chosen(doc)).toEqual(["First", "Beta", "Other"]);
    expect(doc.getElementById("citation-details-title")!.textContent).toBe("Citation Details (3)");
    const remove = (i: number) => (rows(doc)[i].querySelector(".citation-detail-remove") as any).click();
    remove(1);
    expect(chosen(doc)).toEqual(["First", "Other"]);
    press(doc); await tick();
    remove(1);
    expect(box(doc.querySelector("#results-container .result-card:not(.existing-item-card)") ?? cards(doc)[0])).toBeTruthy();
    remove(0);
    expect(box(cards(doc)[0]).checked).toBe(false);
    box(cards(doc)[0]).click();
    await cite(doc);
    expect(io.citation.citationItems.map((i: any) => [i.id, i.locator])).toEqual([[1, "4"]]);
    expect(state.added).toEqual([]);
  });

  it("keeps the selection still while it is being cited, and Ctrl+Enter presses no button", async () => {
    const { doc, io, win } = await open([{ id: 1, locator: "4" }]);
    await go(doc, "10.1234/ab", [{ id: "crossref:a", title: "Alpha", doi: "10.1234/ab" }]);
    let press: any;
    win.addEventListener("keydown", (e: any) => { press = e; });
    key(win, "Enter", true);
    expect(press.defaultPrevented).toBe(true);
    type(doc.getElementById("search-input"), "10.1234/ac");
    (rows(doc)[1].querySelector(".citation-detail-remove") as any).click();
    expect(chosen(doc)).toEqual(["First", "Alpha"]);
    await tick();
    expect(io.citation.citationItems.map((i: any) => i.id)).toEqual([1, 500]);
  });

  it("has nothing to tick when the records merged into one are of different works or editions", async () => {
    const { doc } = await open([]);
    await go(doc, "alpha", [{ ...A, conflicting: true }]);
    const book = { id: "e1", title: "Handbook", isbn: "9783161484100", itemType: "book", year: 1990 };
    await go(doc, "9783161484100", [{ ...book, _zoteroItemId: 9 }, { ...book, id: "e2", year: 2020 }]);
    await go(doc, "9783161484100", [{ ...book, title: "Handbook: Toxicology" }, { ...book, id: "e2", title: "Handbook: Pathology" }]);
    await go(doc, "9783161484100", [{ ...book, volume: "1", isbn: "9783161484100 9780306406157" }]);
    expect(chosen(doc)).toEqual([]);
  });

  it("changes neither the document nor the library by itself", async () => {
    const { doc, io } = await open([]);
    await go(doc, "10.1234/ab", [{ id: "crossref:a", title: "Alpha", doi: "10.1234/ab" }]);
    key(doc.getElementById("search-input"), "Enter"); await tick();
    expect(chosen(doc)).toEqual(["Alpha"]);
    expect(state.added).toEqual([]);
    expect(io.accept).not.toHaveBeenCalled();
  });

  it("goes back when a replaced identifier is undone", async () => {
    const { doc } = await open([]);
    enter(doc, "search-input", "10.1234/ab", "all"); await go(doc, "10.1234/ab", [A]);
    enter(doc, "search-input", "10.1234/abc", "all"); await go(doc, "10.1234/abc", [B]);
    expect(chosen(doc)).toEqual(["Alpha", "Beta"]);
    enter(doc, "search-input", "10.1234/ab", "part"); await go(doc, "10.1234/ab", [A]);
    expect(chosen(doc)).toEqual(["Alpha"]);
  });

  it("does not make Word ask about a standalone search", async () => {
    openSearchDialog(); await tick();
    const win = windows[0]; win.dispatchEvent(new win.Event("load")); await tick();
    await go(win.document, "alpha", [A]);
    expect(win.document.getElementById("selection-count").textContent).toBe("1 selected");
    expect(win.document.getElementById("citation-details-title").textContent).toBe("Selected references (1)");
    expect(rows(win.document)).toHaveLength(1);
    expect(win.document.querySelector(".locator-input")).toBeNull();
    expect(prepareSearchDialogForPendingCitation()).toBe(true);
  });
});

describe("Merge with online results", () => {
  const pick = async (doc: Document, papers: any[]) => { for (const card of await search(doc, papers)) choose(card); await tick(); };
  const mergeButton = (doc: Document) => doc.getElementById("merge-btn") as any;

  it("offers them next to library items and cites the online one that is kept", async () => {
    const { doc, io } = await open([{ id: 1, locator: "5", uris: ["u1"] }]);
    await pick(doc, [{ id: "w1", title: "Web one" }]);
    expect(mergeButton(doc).textContent).toBe("Merge 2");
    mergeButton(doc).click(); await tick();
    expect(state.added).toEqual([]);
    const draft = state.merge.items[1];
    expect(state.merge.items.map((i: any) => i.id ?? i.draft)).toEqual([1, "Web one"]);
    expect(() => state.merge.check()).not.toThrow();
    draft.id = 600; // saved by the merge
    state.merge.onMerged(draft);
    await cite(doc);
    expect(io.citation.citationItems).toEqual([{ id: 600, locator: "5" }]);
  });

  it("takes the library item that an online result already is", async () => {
    const { doc } = await open([{ id: 1 }]);
    await pick(doc, [{ id: "w1", title: "Web one", _found: library[2] }]);
    mergeButton(doc).click(); await tick();
    expect(state.merge.items).toEqual([library[1], library[2]]);
  });

  it("stops when an online result was added while the dialog was open", async () => {
    const { doc } = await open([{ id: 1 }]);
    await pick(doc, [{ id: "w1", title: "Web one" }]);
    mergeButton(doc).click(); await tick();
    (doc.getElementById("add-library-btn") as any).click(); await tick();
    state.added.forEach(p => { p._zoteroItemId = 700; });
    expect(() => state.merge.check()).toThrow("added to the library meanwhile");
  });

  it("says so when all selected references are one library item", async () => {
    const { doc } = await open([{ id: 1 }]);
    await pick(doc, [{ id: "w1", title: "Web one", _found: library[1] }]);
    mergeButton(doc).click(); await tick();
    expect(state.merge).toBeNull();
    expect(mergeButton(doc).textContent).toBe("Already one library item");
  });
});

describe("INT-01: references that are not in the library", () => {
  it("are listed as document references, without library actions", async () => {
    const { doc } = await open([embedded("A"), { id: 1 }]);
    expect(cards(doc)).toHaveLength(2);
    const card = cards(doc)[0];
    expect(card.textContent).toContain("External A");
    expect(card.textContent).toContain("Ionescu");
    expect(card.textContent).toContain("not in your library");
    expect([...card.querySelectorAll("button")].map(b => b.textContent)).not.toContain("Edit");
    expect([...card.querySelectorAll("button")].map(b => b.textContent)).not.toContain("AutoUpdate");
    expect(doc.getElementById("merge-btn")!.style.display).toBe("none");
  });

  it("survive an update without changes, with every property and the order", async () => {
    const items = [
      { ...embedded("A"), locator: "12", label: "chapter", prefix: "see ", suffix: ", x", "author-only": true, "locator-date": "2020", infix: "i", custom: { a: 1 } },
      { id: 1, uris: ["u1"], itemData: { id: 1 }, locator: "7", "suppress-author": true, unknown: "kept" },
      embedded("B"),
    ];
    const { doc, io, shown } = await open(clone(items));
    await cite(doc);
    await shown;
    expect(io.citation.citationItems).toEqual(items);
    expect(io.citation.properties).toEqual({ unsorted: true });
    expect(state.added).toEqual([]);
  });

  it("keep an item without id or data, and one Zotero cannot load", async () => {
    const items = [{ locator: "3" }, { id: 777, prefix: "cf. " }, { id: "boom" }, { id: 1 }];
    const { doc, io } = await open(clone(items));
    expect(cards(doc)).toHaveLength(4);
    await cite(doc);
    expect(io.citation.citationItems).toEqual(items);
  });

  it("lose only the unchecked one", async () => {
    const { doc, io } = await open([embedded("A"), { id: 1 }, embedded("B")]);
    box(cards(doc)[0]).click();
    await cite(doc);
    expect(io.citation.citationItems.map((i: any) => i.id)).toEqual([1, "sess1/B"]);
  });

  it("are not imported by Add to Library", async () => {
    const { doc } = await open([embedded("A")]);
    (doc.getElementById("add-library-btn") as any).click();
    await tick();
    expect(state.added).toEqual([]);
  });

  it("do not count for Merge", async () => {
    const { doc } = await open([embedded("A"), { id: 1 }, { id: 2 }]);
    expect(doc.getElementById("merge-btn")!.style.display).toBe("none");
    box(cards(doc)[0]).click();
    expect(doc.getElementById("merge-btn")!.textContent).toBe("Merge 2");
  });
});

describe("INT-05: one work cited several times", () => {
  const twice = () => [{ id: 1, locator: "5", label: "page" }, { id: 2 }, { id: 1, locator: "9", label: "chapter" }];

  it("keeps each occurrence with its own locator", async () => {
    const { doc, io } = await open(twice());
    expect(rows(doc)).toHaveLength(3);
    await cite(doc);
    expect(io.citation.citationItems).toEqual(twice());
  });

  it("unchecks one occurrence and keeps the order after a re-check", async () => {
    const { doc, io } = await open(twice());
    box(cards(doc)[2]).click();
    box(cards(doc)[0]).click();
    box(cards(doc)[0]).click();
    await cite(doc);
    expect(io.citation.citationItems).toEqual(twice().slice(0, 2));
  });

  it("applies panel edits over the original properties", async () => {
    const { doc, io } = await open([
      { id: 1, locator: "5", label: "page", prefix: "see ", infix: "i" }, { id: 1, locator: "9", label: "opus" }, { id: 2 },
    ]);
    type(rows(doc)[0].querySelector(".locator-input"), "");
    type(rows(doc)[0].querySelector(".prefix-input"), "cf. ");
    type(rows(doc)[1].querySelector(".locator-input"), "10");
    type(rows(doc)[2].querySelector(".locator-input"), "3");
    await cite(doc);
    expect(io.citation.citationItems).toEqual([
      { id: 1, prefix: "cf. ", infix: "i" }, { id: 1, locator: "10", label: "opus" }, { id: 2, locator: "3", label: "page" },
    ]);
  });

  it("still drops a paper that is already in the citation or chosen from two sources", async () => {
    const { doc, io } = await open([{ id: 1, locator: "5" }]);
    const found = await search(doc, [
      { id: "zotero-local:1", title: "First", _zoteroItemId: 1 }, { id: "pubmed:9", title: "N1", _newId: 9 }, { id: "crossref:9", title: "N2", _newId: 9 },
    ]);
    found.forEach(choose);
    await cite(doc);
    expect(io.citation.citationItems).toEqual([{ id: 1, locator: "5" }, { id: 9 }]);
  });

  it("adds a second occurrence when the new one has its own locator", async () => {
    const { doc, io } = await open([{ id: 1, locator: "5" }]);
    const found = await search(doc, [{ id: "zotero-local:1", title: "First", _zoteroItemId: 1 }]);
    choose(found[0]);
    type(rows(doc)[1].querySelector(".locator-input"), "8");
    await cite(doc);
    expect(io.citation.citationItems).toEqual([{ id: 1, locator: "5" }, { id: 1, locator: "8", label: "page" }]);
  });

  it("offers Merge for different items only and keeps the locators of the merged ones", async () => {
    const one = await open([{ id: 1, locator: "5" }, { id: 1, locator: "9" }]);
    expect(one.doc.getElementById("merge-btn")!.style.display).toBe("none");
    one.win.close();
    await one.shown;

    const { doc, io } = await open([{ id: 1, locator: "5", uris: ["u1"] }, { id: 1, locator: "9" }, { id: 2 }, { id: 3, locator: "4", uris: ["u3"] }]);
    expect(doc.getElementById("merge-btn")!.textContent).toBe("Merge 3");
    (doc.getElementById("merge-btn") as any).click();
    expect(state.merge.items.map((i: any) => i.id)).toEqual([1, 2, 3]);
    state.merge.onMerged(library[1]);
    await cite(doc);
    expect(io.citation.citationItems).toEqual([{ id: 1, locator: "5", uris: ["u1"] }, { id: 1, locator: "9" }, { id: 1, locator: "4" }]);
  });
});

describe("INT-05: merging works cited several times", () => {
  const p1 = { locator: "1", label: "page" };
  it.each([
    ["a p.1, a, b", [{ id: 1, ...p1 }, { id: 1 }, { id: 2 }], [{ id: 1, ...p1 }, { id: 1 }]],
    ["a, a p.1, b p.1", [{ id: 1 }, { id: 1, ...p1 }, { id: 2, ...p1 }], [{ id: 1 }, { id: 1, ...p1 }]],
    ["b p.1, a, b", [{ id: 2, ...p1 }, { id: 1 }, { id: 2 }], [{ id: 1, ...p1 }, { id: 1 }]],
    ["b, c, a p.1", [{ id: 2 }, { id: 3 }, { id: 1, ...p1 }], [{ id: 3 }, { id: 1, ...p1 }]],
    ["b author-only, a", [{ id: 2, "author-only": true }, { id: 1 }], [{ id: 1, "author-only": true }, { id: 1 }]],
    ["b, b p.1, a p.1", [{ id: 2 }, { id: 2, ...p1 }, { id: 1, ...p1 }], [{ id: 1 }, { id: 1, ...p1 }]],
    ["b, b author-only, a author-only", [{ id: 2 }, { id: 2, "author-only": true }, { id: 1, "author-only": true }], [{ id: 1 }, { id: 1, "author-only": true }]],
    ["b p.1, b, a, a p.1", [{ id: 2, ...p1 }, { id: 2 }, { id: 1 }, { id: 1, ...p1 }], [{ id: 1 }, { id: 1, ...p1 }]],
  ])("%s", async (_name, items, expected) => {
    const { doc, io } = await open(clone(items));
    const third = cards(doc)[items.findIndex(i => i.id === 3)];
    if (third) box(third).click(); // Not part of the merge
    (doc.getElementById("merge-btn") as any).click();
    state.merge.onMerged(library[1]);
    if (third) box(third).click();
    await cite(doc);
    expect(io.citation.citationItems).toEqual(expected);
  });

  it("keeps the position when the master was only just selected", async () => {
    const { doc, io } = await open([{ id: 2 }, embedded("A")]);
    box(cards(doc)[1]).click();
    choose((await search(doc, [{ id: "zotero-local:1", title: "First", _zoteroItemId: 1 }]))[0]);
    (doc.getElementById("merge-btn") as any).click();
    state.merge.onMerged(library[1]);
    box(cards(doc)[1]).click();
    await cite(doc);
    expect(io.citation.citationItems.map((i: any) => i.id)).toEqual([1, "sess1/A"]);
  });
});

describe("INT-08: a selection in the open search", () => {
  let answer: number, ask: any;
  beforeEach(() => {
    answer = 1;
    ask = vi.fn(() => answer);
    (globalThis as any).Services = { prompt: { confirmEx: ask, BUTTON_POS_0: 1, BUTTON_POS_1: 256, BUTTON_TITLE_IS_STRING: 127, BUTTON_POS_1_DEFAULT: 1 << 24 } };
  });
  afterEach(() => { delete (globalThis as any).Services; });

  async function standalone(selected: number) {
    openSearchDialog();
    const win = windows[0];
    win.dispatchEvent(new win.Event("load"));
    await tick();
    const found = await search(win.document, [{ id: "x", title: "One", doi: "10.1/x" }, { id: "y", title: "Two", doi: "10.1/y" }]);
    for (const card of found.slice(0, selected)) choose(card);
    return win;
  }
  /** Add Citation as Zotero runs it: the session opens the citation dialog itself */
  function addCitation(io: any, delayCitationUpdates = false, docField: any = null) {
    const { Integration } = Zotero as any, I = new Integration.Interface();
    I._session = {
      init: vi.fn(async () => {}), data: { prefs: { delayCitationUpdates } }, updateDocument: vi.fn(), writeDelayedCitation: vi.fn(),
      cite: vi.fn(async () => { await Integration.displayDialog(URL_8, "", io, "citation"); return []; }),
    };
    I._doc = { cursorInField: async () => docField };
    return { session: I._session, command: I.addCitation() as Promise<any> };
  }

  it.each([[false, null], [true, null], [false, {}], [true, {}]])("is kept by default and the command ends (delayed %s, field %s)", async (delay, field) => {
    const win = await standalone(2);
    win.focus.mockClear();
    const io = makeIO([]);
    (Zotero as any).Integration.currentDoc = {};
    const { command, session } = addCitation(io, delay, field);
    expect(await settled(command)).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    const [, title, text, flags, first, second] = ask.mock.calls[0];
    expect(title).toContain("2 selected references");
    expect(text).toContain("2 selected references");
    expect([first, second]).toEqual(["Discard selection and continue", "Keep selection"]);
    expect(flags & (1 << 24)).toBeTruthy();
    expect(session.cite).not.toHaveBeenCalled();
    expect(windows).toHaveLength(1);
    expect(win.closed).toBe(false);
    expect(win.document.getElementById("selection-count")!.textContent).toBe("2 selected");
    // The document comes to the front at the end of the command, the search after it
    win.focus.mockClear();
    (Zotero as any).Integration.currentDoc = false;
    await tick(130);
    expect(win.focus).toHaveBeenCalled();
  });

  it("is given up on request, asked once", async () => {
    answer = 0;
    const win = await standalone(1);
    const io = makeIO([]);
    const { command } = addCitation(io);
    await tick();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][1]).toMatch(/1 selected reference$/);
    expect(win.closed).toBe(true);
    expect(windows).toHaveLength(2);
    windows[1].close();
    await command;
  });

  it.each([["Zotero 8", {}], ["Zotero 7", { cancel: undefined }]])("cancels an edit that comes straight to the dialog (%s)", async (_v, extra) => {
    const win = await standalone(1);
    const io = makeIO([{ id: 1 }], extra);
    const shown = (Zotero as any).Integration.displayDialog(URL_8, "", io, "citation");
    expect(await settled(shown)).toBe(true);
    expect(io.accept).toHaveBeenCalledTimes(1);
    expect(io.citation.citationItems).toEqual([]);
    expect(native).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(windows).toEqual([win]);
    expect(win.closed).toBe(false);
  });

  it.each([["keep", 1], ["discard", 0]])("closes the search when the add-on was disabled while asking (%s)", async (_n, reply) => {
    const win = await standalone(2), close = win.close;
    ask.mockImplementation(() => {
      win.close = vi.fn(); // The window under a modal question ignores close()
      (searchDialog as any).closeDialogForShutdown();
      win.close = close;
      return reply;
    });
    const asked = win.focus.mock.calls.length;
    searchDialog.prepareSearchDialogForPendingCitation();
    expect(win.closed).toBe(true);
    await tick(130);
    expect(win.focus.mock.calls.length).toBeLessThanOrEqual(asked + 1);
  });

  it("leaves the edit to Zotero's dialog when the add-on was disabled while asking", async () => {
    await standalone(2);
    ask.mockImplementation(() => { (searchDialog as any).closeDialogForShutdown(); return 0; });
    const accept = vi.fn(), cancel = vi.fn();
    expect(() => searchDialog.openSearchDialogForCitation({ citation: { citationItems: [] } }, [], accept, cancel)).toThrow();
    expect(accept).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("asks nothing when nothing is selected", async () => {
    const win = await standalone(0);
    const { command } = addCitation(makeIO([]));
    await tick();
    expect(ask).not.toHaveBeenCalled();
    expect(win.closed).toBe(true);
    windows[1].close();
    await command;
  });
});

const commandWindow = () => (Zotero as any).Integration.currentWindow;
const settled = async (p: Promise<any>) => Promise.race([p.then(() => true), tick(60).then(() => false)]);

describe("INT-02: a citation always ends", () => {
  it("stays attached when the search is opened from the menu over it", async () => {
    const { win, doc, io, shown } = await open([{ id: 1 }]);
    box(cards(doc)[0]).click();
    openSearchDialog();
    expect(windows).toHaveLength(1);
    expect(win.focus).toHaveBeenCalled();
    expect(doc.getElementById("add-cite-btn")!.textContent).toBe("Update (Shift+Enter)");
    (doc.getElementById("cancel-btn") as any).click();
    expect(await settled(shown)).toBe(true);
    expect(io.cancel).toHaveBeenCalledTimes(1);
    expect(win.closed).toBe(true);
  });

  it.each(["close button", "Escape", "window X", "window X before the page is ready"])("ends once on %s", async (how) => {
    const { win, doc, io, shown } = how.endsWith("ready")
      ? await (async () => {
        const io = makeIO([{ id: 1 }]);
        const shown = (Zotero as any).Integration.displayDialog(URL_8, "", io, "citation");
        return { io, shown, win: windows[0], doc: windows[0].document };
      })()
      : await open([{ id: 1 }]);
    if (how === "close button") (doc.getElementById("close-btn") as any).click();
    else if (how === "Escape") key(doc.body, "Escape");
    else win.close();
    expect(await settled(shown)).toBe(true);
    expect(io.accept).toHaveBeenCalledTimes(1);
    expect(io.cancel).toHaveBeenCalledTimes(1);
    expect(commandWindow()).toBe(false);
  });

  it("keeps the dialog open for a retry when Zotero does not take the citation", async () => {
    let done: any;
    const accept = vi.fn(() => { if (accept.mock.calls.length === 1) throw new Error("busy"); done?.(); });
    const { win, doc, io, shown } = await open([{ id: 1 }], { accept, cancel: vi.fn() });
    const before = io.citation.citationItems;
    await cite(doc);
    expect(win.closed).toBe(false);
    expect(doc.getElementById("add-cite-btn")!.textContent).toBe("Retry");
    expect(io.citation.citationItems).toBe(before);
    await cite(doc);
    expect(await settled(shown)).toBe(true);
    expect(io.citation.citationItems).toEqual([{ id: 1 }]);
    expect(io.cancel).not.toHaveBeenCalled();
  });

  it("hands over to Zotero's own dialog, untouched, when ours cannot open", async () => {
    for (const broken of [
      { getMainWindow: () => null },
      { getMainWindow: () => ({ openDialog: () => null }) },
      { getMainWindow: () => ({ openDialog: () => { throw new Error("no window"); } }) },
    ]) {
      native.mockClear();
      Object.assign((globalThis as any).Zotero, broken);
      const items = [embedded("A")];
      const io = makeIO(items);
      await (Zotero as any).Integration.displayDialog(URL_8, "m", io, "citation");
      expect(native).toHaveBeenCalledWith(URL_8, "m", io, "citation");
      expect(io.citation.citationItems).toBe(items);
      expect(io.accept).not.toHaveBeenCalled();
    }
  });

  it("names the button as before after a cite with nothing selected", async () => {
    const { doc } = await open([{ id: 1 }]);
    box(cards(doc)[0]).click();
    await cite(doc);
    expect(doc.getElementById("add-cite-btn")!.textContent).toBe("No papers selected!");
    await tick(2100);
    expect(doc.getElementById("add-cite-btn")!.textContent).toBe("Update (Shift+Enter)");
  });

  it("does not let a cancelled citation finish into the next one", async () => {
    const { addToZotero } = await import("../src/modules/zotero-bridge");
    let release: any;
    vi.mocked(addToZotero).mockImplementationOnce(() => new Promise(r => { release = r; }) as any);
    const first = await open([]);
    choose((await search(first.doc, [{ id: "crossref:1", title: "Slow" }]))[0]);
    await cite(first.doc);
    (first.doc.getElementById("cancel-btn") as any).click();
    await first.shown;
    const second = await open([{ id: 2 }]);
    release({ id: 9 });
    await tick();
    expect(second.win.closed).toBe(false);
    await cite(second.doc);
    expect(await settled(second.shown)).toBe(true);
    expect(second.io.citation.citationItems).toEqual([{ id: 2 }]);
  });

  it("does not add the papers twice when Ctrl+Enter is repeated", async () => {
    const { win, doc, io } = await open([]);
    choose((await search(doc, [{ id: "crossref:1", title: "New" }]))[0]);
    key(doc.body, "Enter", true);
    key(doc.body, "Enter", true);
    await tick();
    expect(state.added).toHaveLength(1);
    expect(io.accept).toHaveBeenCalledTimes(1);
    expect(win.closed).toBe(true);
  });

  it("can be ended for shutdown without changing the document", async () => {
    const { win, io, shown } = await open([{ id: 1 }]);
    (searchDialog as any).closeDialogForShutdown();
    expect(await settled(shown)).toBe(true);
    expect(io.cancel).toHaveBeenCalledTimes(1);
    expect(win.closed).toBe(true);
    (searchDialog as any).closeDialogForShutdown();
  });
});

describe("INT-08: a second command", () => {
  it("finds the dialog changed only after the user changed something", async () => {
    const { doc } = await open([{ id: 1 }]);
    expect(commandWindow().isPristine).toBe(true);
    type(rows(doc)[0].querySelector(".prefix-input"), "see ");
    expect(commandWindow().isPristine).toBe(false);
  });

  it.each(["result", "existing"])("finds the dialog changed after ticking a %s card", async (which) => {
    const { doc } = await open([{ id: 1 }]);
    const found = await search(doc, [{ id: "crossref:1", title: "New" }, { id: "crossref:2", title: "Other" }]);
    expect(commandWindow().isPristine).toBe(true);
    box(which === "result" ? found[0] : cards(doc)[0]).click();
    expect(commandWindow().isPristine).toBe(false);
  });

  it("does not run inside the first one", async () => {
    let release: any;
    const session = {
      init: vi.fn(async () => {}), data: { prefs: {} },
      cite: vi.fn(() => new Promise(r => { release = r; })), updateDocument: vi.fn(),
    };
    const I = new (Zotero as any).Integration.Interface();
    I._session = session;
    I._doc = { cursorInField: async () => null };
    const first = I.addCitation();
    await tick();
    await I.addCitation();
    expect(session.cite).toHaveBeenCalledTimes(1);
    release([{}]);
    await first;
    const third = I.addCitation();
    await tick();
    expect(session.cite).toHaveBeenCalledTimes(2);
    release([]);
    await third;
  });
});

describe("UX-02: keys in Settings", () => {
  async function openSettings() {
    const ctx = await open([{ id: 1 }]);
    const btn = ctx.doc.getElementById("settings-btn") as HTMLElement;
    btn.focus();
    btn.click();
    const modal = ctx.doc.querySelector(".settings-modal") as HTMLElement;
    return { ...ctx, btn, modal };
  }

  it("moves the focus in, and Escape closes Settings only", async () => {
    const { win, doc, btn, modal } = await openSettings();
    expect(modal.contains(doc.activeElement)).toBe(true);
    key(doc.activeElement, "Escape");
    expect(doc.querySelector(".settings-modal")).toBeNull();
    expect(win.closed).toBe(false);
    expect(doc.activeElement).toBe(btn);
  });

  it.each(["Escape", "Enter"])("%s with the focus outside the panel does not reach the citation", async (k) => {
    const { win, doc, io } = await openSettings();
    key(doc.body, k, k === "Enter");
    await tick();
    expect(win.closed).toBe(false);
    expect(io.accept).not.toHaveBeenCalled();
  });

  it("Ctrl+Enter in a field saves the settings without citing", async () => {
    const { win, doc, io, modal } = await openSettings();
    key(modal.querySelector("input[type=number]"), "Enter", true);
    await tick();
    expect(doc.querySelector(".settings-modal")).toBeNull();
    expect(win.closed).toBe(false);
    expect(io.accept).not.toHaveBeenCalled();
  });

  it("opens one panel only, and the shortcuts work again after it", async () => {
    const { win, doc, btn, io } = await openSettings();
    btn.click();
    expect(doc.querySelectorAll(".settings-modal")).toHaveLength(1);
    key(doc.activeElement, "Escape");
    key(doc.body, "Enter", true);
    await tick();
    expect(io.accept).toHaveBeenCalledTimes(1);
    expect(win.closed).toBe(true);
  });
});

describe("INT-03, INT-04: Zotero 7", () => {
  const DIR = "chrome://zotero/content/integration/";

  it.each(["quickFormat.xhtml", "addCitationDialog.xhtml"])("replaces %s, called without a window type", async (page) => {
    const io = makeIO([{ id: 1 }], { cancel: undefined });
    const shown = (Zotero as any).Integration.displayDialog(DIR + page, "", io);
    await tick();
    expect(native).not.toHaveBeenCalled();
    windows[0].dispatchEvent(new windows[0].Event("load"));
    await tick();
    // Like quickFormat: an emptied list on Cancel, which Zotero reads as "cancelled"
    windows[0].close();
    expect(await settled(shown)).toBe(true);
    expect(io.accept).toHaveBeenCalledTimes(1);
    expect(io.citation.citationItems).toEqual([]);
  });

  it.each([
    DIR + "insertNoteDialog.xhtml", DIR + "integrationDocPrefs.xhtml", DIR + "editBibliographyDialog.xhtml",
    "chrome://zotero/content/selectItemsDialog.xhtml",
  ])("leaves %s to Zotero", async (url) => {
    const io = makeIO([]);
    await (Zotero as any).Integration.displayDialog(url, "resizable", io);
    expect(native).toHaveBeenCalledWith(url, "resizable", io);
    expect(windows).toHaveLength(0);
  });

  it("writes a delayed citation to the field Zotero 7 keeps in _field", async () => {
    const field = { name: "field" }, citation = { _field: field, _fieldIndex: 0 };
    const session = {
      init: vi.fn(async () => {}), data: { prefs: { delayCitationUpdates: true } },
      cite: vi.fn(async () => [citation]), writeDelayedCitation: vi.fn(), updateDocument: vi.fn(),
    };
    const I = new (Zotero as any).Integration.Interface();
    I._session = session;
    I._doc = { cursorInField: async () => null };
    await I.addCitation();
    expect(session.writeDelayedCitation).toHaveBeenCalledWith(field, citation);
  });
});

describe("INT-07: patches of other add-ons", () => {
  it("are kept, with ours passing the calls through", async () => {
    const { Integration } = Zotero as any;
    const nativeAdd = vi.fn(async () => "native");
    unpatchCitationDialog();
    Integration.displayDialog = native;
    Integration.Interface.prototype.addCitation = nativeAdd;
    patchCitationDialog();
    const ours = Integration.displayDialog, oursAdd = Integration.Interface.prototype.addCitation;
    const theirs = function (this: any, ...a: any[]) { return ours.apply(this, a); };
    const theirsAdd = function (this: any, ...a: any[]) { return oursAdd.apply(this, a); };
    Integration.displayDialog = theirs;
    Integration.Interface.prototype.addCitation = theirsAdd;

    unpatchCitationDialog();
    expect(Integration.displayDialog).toBe(theirs);
    expect(Integration.Interface.prototype.addCitation).toBe(theirsAdd);
    const io = makeIO([]);
    await Integration.displayDialog(URL_8, "m", io, "citation");
    expect(native).toHaveBeenCalledWith(URL_8, "m", io, "citation");
    expect(await new Integration.Interface().addCitation()).toBe("native");
    expect(windows).toHaveLength(0);

    // Enabled again on top of the other add-on
    patchCitationDialog();
    void Integration.displayDialog(URL_8, "m", makeIO([]), "citation");
    await tick();
    expect(windows).toHaveLength(1);
    windows[0].close();
    unpatchCitationDialog();
    expect(Integration.displayDialog).toBe(theirs);
  });

  it("replaces a wrapper left by a previous load instead of stacking on it", async () => {
    const { Integration } = Zotero as any;
    vi.resetModules();
    const next = await import("../src/modules/integration-patch");
    next.patchCitationDialog(); // The previous instance never got its shutdown
    next.unpatchCitationDialog();
    expect(Integration.displayDialog).toBe(native);
  });

  it("does not unwrap another add-on built from the same code", () => {
    const { Integration } = Zotero as any;
    unpatchCitationDialog();
    const theirs: any = vi.fn();
    theirs._instantCitePatch = { addonID: "instantcite-wordcraft@example", active: true, original: native };
    Integration.displayDialog = theirs;
    patchCitationDialog();
    expect(theirs._instantCitePatch.active).toBe(true);
    unpatchCitationDialog();
    expect(Integration.displayDialog).toBe(theirs);
  });

  it("goes back to Zotero's functions when nobody else changed them", () => {
    unpatchCitationDialog();
    expect((Zotero as any).Integration.displayDialog).toBe(native);
  });
});

it("remembers the window when the dialog page replaces its blank one", () => {
  const listeners: Array<() => void> = [];
  const win: any = { closed: false, location: "about:blank", focus: vi.fn(), addEventListener: (e: string, f: () => void) => { if (e === "unload") listeners.push(f); } };
  openFreshDialogWindow({ openDialog: () => win } as any, vi.fn());
  listeners.forEach(f => f());
  expect(getPersistentDialogWindow()).toBe(win);
  win.location = "chrome://instantcite/content/instantcite.xhtml";
  listeners.forEach(f => f());
  expect(getPersistentDialogWindow()).toBe(null);
});

it("closes a standalone search before Word prepares a citation", async () => {
  openSearchDialog();
  expect(prepareSearchDialogForPendingCitation()).toBe(true);
  expect(windows[0].closed).toBe(true);
});

describe("The works the document cites", () => {
  const titles = (doc: Document) => [...doc.querySelectorAll("#results-container .result-card")]
    .map(c => (c.querySelector(".badge-doc") ? "*" : "") + c.querySelector(".result-title")!.textContent);
  /** An `io` whose document answers when told to */
  async function openIn(citations: any[][]) {
    Object.assign((Zotero as any).Items, { getAsync: async (ids: number[]) => ids.map(id => library[id]), loadDataTypes: async () => {} });
    (Zotero as any).ItemTypes = { getName: () => "journalArticle" };
    (Zotero as any).Utilities = {};
    const byItem: Record<string, any[]> = {};
    citations.forEach((citationItems, zoteroIndex) => {
      for (const i of citationItems) (byItem[i.id] ??= []).push({ citationID: "c" + zoteroIndex, properties: { zoteroIndex }, citationItems });
    });
    let answer = () => {};
    const allCitedDataLoadedPromise = new Promise(r => { answer = () => r([-1, byItem]); });
    return { ...await open([], { allCitedDataLoadedPromise }), answer: async () => { answer(); await tick(); } };
  }
  const status = (doc: Document) => doc.getElementById("document-status")!.textContent;
  const filter = (doc: Document) => doc.getElementById("document-filter") as HTMLInputElement;

  it("come first as soon as the document is read, also in a finished search", async () => {
    const { doc, answer } = await openIn([[embedded("K")], [{ id: 2 }]]);
    expect(status(doc)).toMatch(/reading/);
    await search(doc, [{ id: "crossref:q", title: "Query online" }, { id: "zotero-local:2", title: "Second", sources: ["Zotero"], _zoteroItemId: 2 }]);
    expect(titles(doc)).toEqual(["Second", "Query online"]);
    await answer();
    expect(titles(doc)).toEqual(["*Second", "Query online"]);
    expect(status(doc)).toBe("2");
  });

  it("says how often each one is cited, and Alt+D shows only them", async () => {
    const { doc, answer } = await openIn([[{ id: 2 }], [{ id: 2 }]]);
    const chip = doc.getElementById("document-chip")!;
    expect(chip.hidden).toBe(false);
    await search(doc, [{ id: "crossref:q", title: "Query online" }, { id: "zotero-local:2", title: "Second", sources: ["Zotero"], _zoteroItemId: 2 }]);
    await answer();
    expect(doc.querySelector("#results-container .badge-doc")!.textContent).toBe("Cited in this document \u00b7 2\u00d7");
    const altD = () => field(doc).dispatchEvent(new (doc.defaultView as any).KeyboardEvent("keydown", { key: "d", code: "KeyD", altKey: true, bubbles: true, cancelable: true }));
    altD();
    expect(filter(doc).checked).toBe(true);
    expect(titles(doc)).toEqual(["*Second"]);
    expect(doc.getElementById("announce")!.textContent).toBe("Only references cited in this document");
    altD();
    expect(titles(doc)).toHaveLength(2);
  });

  it("can be listed without a search and cited again as the document holds them", async () => {
    const { doc, io, answer } = await openIn([[{ ...embedded("K"), locator: "7" }], [{ id: 2 }]]);
    expect(filter(doc).disabled).toBe(true);
    await answer();
    filter(doc).click();
    expect(titles(doc)).toEqual(["*Second", "*External K"]);
    choose(doc.querySelectorAll("#results-container .result-card")[1]);
    await cite(doc);
    expect(state.added).toEqual([]);
    expect(io.citation.citationItems).toEqual([embedded("K")]);
  });

  it("are not ticked in place of the one work a search found", async () => {
    const { doc, answer } = await openIn([[embedded("K")]]);
    await answer();
    await search(doc, [{ id: "zotero-local:2", title: "External second", sources: ["Zotero"], _zoteroItemId: 2 }], "external");
    expect(titles(doc)).toHaveLength(2);
    expect(rows(doc)).toHaveLength(0);
  });

  it("are not imported when the document holds too little to cite them again", async () => {
    const { uris: _, ...bare } = embedded("K") as any;
    const { doc, io, answer } = await openIn([[bare]]);
    await answer();
    filter(doc).click();
    choose(doc.querySelector("#results-container .result-card"));
    (doc.getElementById("add-cite-btn") as any).click();
    await tick();
    expect(state.added).toEqual([]);
    expect(io.citation.citationItems).toEqual([]);
  });

  it("are said to be out of reach when the editor does not give them", async () => {
    const { doc } = await open([]);
    expect(status(doc)).toBe("citations not available");
    expect(filter(doc).disabled).toBe(true);
  });
});

const press = (target: any, k: string, init: Record<string, unknown> = {}) => {
  const event = new (target.ownerDocument.defaultView as any).KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};
const shiftEnter = (target: any, init: Record<string, unknown> = {}) => press(target, "Enter", { shiftKey: true, ...init });
const field = (doc: Document, id = "search-input") => doc.getElementById(id) as HTMLInputElement;
const citeText = (doc: Document) => doc.getElementById("add-cite-btn")!.textContent;
const TWO = [{ id: "zotero-local:2", title: "Second", _zoteroItemId: 2 }, { id: "zotero-local:3", title: "Third", _zoteroItemId: 3 }];
const A_THIRD = { id: "crossref:x", title: "Unwanted" };
const sent = (io: any) => io.citation.citationItems.map((i: any) => i.id);

describe("Shift+Enter inserts", () => {
  it("inserts from the search field, with what earlier searches selected, and starts no search", async () => {
    const { doc, io, win, shown } = await open([]);
    box((await search(doc, [TWO[0], A_THIRD]))[0]).click();
    box((await search(doc, [TWO[1], A_THIRD]))[0]).click();
    type(rows(doc)[0].querySelector(".locator-input"), "7");
    type(rows(doc)[0].querySelector(".prefix-input"), "see ");
    type(rows(doc)[1].querySelector(".suffix-input"), ", table 1");
    vi.mocked(orchestrateSearch).mockClear();
    field(doc).focus();
    expect(shiftEnter(field(doc)).defaultPrevented).toBe(true);
    await shown;
    expect(io.citation.citationItems).toEqual([{ id: 2, locator: "7", label: "page", prefix: "see " }, { id: 3, suffix: ", table 1" }]);
    expect(orchestrateSearch).not.toHaveBeenCalled();
    expect(win.closed).toBe(true);
  });

  it.each(["cancel-btn", "close-btn", "search-btn", "add-library-btn"])("presses no button when %s has the focus", async (id) => {
    const { doc, io } = await open([{ id: 1 }]);
    const btn = doc.getElementById(id)!;
    btn.focus();
    expect(shiftEnter(btn).defaultPrevented).toBe(true);
    await tick();
    expect(sent(io)).toEqual([1]);
    expect(io.cancel).not.toHaveBeenCalled();
    expect(state.added).toEqual([]);
  });

  it.each(["adv-title", "adv-year", "year-from"])("inserts from %s without a search", async (id) => {
    const { doc, io } = await open([{ id: 1 }]);
    vi.mocked(orchestrateSearch).mockClear();
    shiftEnter(field(doc, id));
    await tick();
    expect(sent(io)).toEqual([1]);
    expect(orchestrateSearch).not.toHaveBeenCalled();
  });

  it("inserts from a result, from a page field and from a source tab", async () => {
    for (const from of [".result-checkbox", ".locator-input", ".tab"]) {
      const { doc, io } = await open([{ id: 1 }]);
      choose((await search(doc, [TWO[0]]))[0]);
      shiftEnter(doc.querySelector(from)!);
      await tick();
      expect(sent(io)).toEqual([1, 2]);
    }
  });

  it("does nothing with nothing selected: no citation, no search, the window and the focus stay", async () => {
    const { doc, io, win } = await open([]);
    vi.mocked(orchestrateSearch).mockClear();
    field(doc).focus();
    shiftEnter(field(doc));
    await tick();
    expect([io.accept.mock.calls.length, io.cancel.mock.calls.length, win.closed]).toEqual([0, 0, false]);
    expect(doc.activeElement).toBe(field(doc));
    expect(citeText(doc)).toBe("No papers selected!");
    expect(orchestrateSearch).not.toHaveBeenCalled();
  });

  it("outside a citation adds and closes, and with nothing selected keeps the window open", async () => {
    openSearchDialog();
    const win = windows[0];
    win.dispatchEvent(new win.Event("load"));
    const doc = win.document as Document;
    shiftEnter(field(doc));
    await tick();
    expect(win.closed).toBe(false);
    expect(citeText(doc)).toBe("No papers selected!");
    choose((await search(doc, [{ id: "crossref:1", title: "New" }]))[0]);
    shiftEnter(field(doc));
    shiftEnter(field(doc));
    await tick();
    expect(state.added).toHaveLength(1);
    expect(win.close).toHaveBeenCalledTimes(1);
  });

  it("inserts once however often it is pressed while the citation is prepared", async () => {
    const { doc, io } = await open([]);
    choose((await search(doc, [{ id: "crossref:1", title: "New" }]))[0]);
    let finish!: (item: any) => void;
    vi.mocked(addToZotero).mockImplementationOnce(() => new Promise(r => { finish = r; }) as any);
    vi.mocked(addToZotero).mockClear();
    for (let i = 0; i < 10; i++) shiftEnter(field(doc));
    key(field(doc), "Enter", true);
    (doc.getElementById("add-cite-btn") as any).click();
    finish({ id: 500 });
    await tick();
    expect(addToZotero).toHaveBeenCalledTimes(1);
    expect(io.accept).toHaveBeenCalledTimes(1);
    expect(sent(io)).toEqual([500]);
  });

  it("ignores a held key, an input method and other modifiers", async () => {
    const { doc, io, win } = await open([{ id: 1 }]);
    vi.mocked(orchestrateSearch).mockClear();
    const q = field(doc);
    shiftEnter(q, { repeat: true });
    shiftEnter(q, { isComposing: true });
    shiftEnter(q, { keyCode: 229 });
    shiftEnter(q, { altKey: true });
    shiftEnter(q, { metaKey: true });
    await tick();
    expect(io.accept).not.toHaveBeenCalled();
    expect(win.closed).toBe(false);
  });

  it.each([["edit-overlay", ""], ["", "instantcite-autoupdate-overlay"]])("does not insert under an open panel %s%s", async (className, id) => {
    const { doc, io, win } = await open([{ id: 1 }]);
    const panel = doc.createElement("div");
    panel.className = className;
    panel.id = id;
    const text = doc.createElement("textarea");
    panel.appendChild(text);
    doc.body.appendChild(panel);
    vi.mocked(orchestrateSearch).mockClear();
    // A new line in the panel's own text
    expect(shiftEnter(text).defaultPrevented).toBe(false);
    // Focus left behind the panel: neither an insert nor a search
    field(doc).value = "x";
    expect(shiftEnter(field(doc)).defaultPrevented).toBe(true);
    await tick();
    expect([io.accept.mock.calls.length, win.closed]).toEqual([0, false]);
    expect(orchestrateSearch).not.toHaveBeenCalled();
  });

  it("keeps the selection after a failure and a retry doubles nothing", async () => {
    const { doc, io, win } = await open([{ id: 1 }]);
    choose((await search(doc, [{ id: "crossref:1", title: "New" }]))[0]);
    vi.mocked(addToZotero).mockRejectedValueOnce(new Error("offline"));
    shiftEnter(field(doc));
    await tick();
    expect(win.closed).toBe(false);
    expect(citeText(doc)).toContain("not added. Retry");
    expect(rows(doc)).toHaveLength(2);
    shiftEnter(field(doc));
    await tick();
    expect(sent(io)).toEqual([1, 500]);
    expect(win.closed).toBe(true);
  });

  it("keeps the citation and the selection when Zotero does not take it", async () => {
    const { doc, io, win } = await open([{ id: 1 }]);
    choose((await search(doc, [TWO[0]]))[0]);
    io.accept.mockImplementationOnce(() => { throw new Error("refused"); });
    shiftEnter(field(doc));
    await tick();
    expect(win.closed).toBe(false);
    expect(citeText(doc)).toBe("Retry");
    expect(io.citation.citationItems).toEqual([{ id: 1 }]);
    expect(rows(doc)).toHaveLength(2);
    shiftEnter(field(doc));
    await tick();
    expect(sent(io)).toEqual([1, 2]);
    expect(win.closed).toBe(true);
  });

  it("does not send an edited citation before its own references are in the selection", async () => {
    const io = makeIO([{ id: 1 }]);
    void (Zotero as any).Integration.displayDialog(URL_8, "", io, "citation");
    await tick();
    const win = windows[windows.length - 1];
    win.dispatchEvent(new win.Event("load"));
    shiftEnter(field(win.document));
    expect(io.accept).not.toHaveBeenCalled();
    await tick();
    expect(rows(win.document)).toHaveLength(1);
  });

  it("says which key inserts, and a plain Enter still searches", async () => {
    const { doc, io } = await open([{ id: 1 }]);
    expect(doc.getElementById("add-cite-btn")!.textContent).toBe("Update (Shift+Enter)");
    vi.mocked(orchestrateSearch).mockClear();
    field(doc).value = "query";
    press(field(doc), "Enter");
    await tick();
    expect(orchestrateSearch).toHaveBeenCalledTimes(1);
    expect(io.accept).not.toHaveBeenCalled();
  });
});

describe("The dialog without a mouse", () => {
  const boxes = (doc: Document) => [...doc.querySelectorAll("#existing-items-container .result-checkbox, #results-container .result-checkbox")] as HTMLInputElement[];
  const active = (doc: Document) => doc.activeElement as HTMLElement;
  const title = (el: Element) => (el.closest(".result-card, .citation-detail-row")!.querySelector(".result-title, .citation-detail-title") as HTMLElement).textContent;
  const chosen = (doc: Document) => rows(doc).map(r => r.querySelector(".citation-detail-title")!.textContent);
  const FOUND = [{ id: "crossref:a", title: "Alpha", _newId: 11 }, { id: "crossref:b", title: "Beta", _newId: 12 }, { id: "crossref:c", title: "Gamma", _newId: 13 }];

  it("goes down from the search field through the references and back", async () => {
    const { doc } = await open([{ id: 1 }]);
    await search(doc, FOUND);
    field(doc).focus();
    press(field(doc), "ArrowDown");
    expect(title(active(doc))).toBe("First");
    press(active(doc), "ArrowDown");
    press(active(doc), "ArrowDown");
    expect(title(active(doc))).toBe("Beta");
    press(active(doc), "End");
    press(active(doc), "ArrowDown");
    expect(title(active(doc))).toBe("Gamma");
    press(active(doc), "Home");
    press(active(doc), "ArrowUp");
    expect(active(doc)).toBe(field(doc));
  });

  it("ticks with Enter, unticks with Delete, and returns to the search field with /", async () => {
    const { doc, io } = await open([]);
    await search(doc, FOUND);
    boxes(doc)[1].focus();
    press(active(doc), "Enter");
    press(active(doc), "Enter", { repeat: true });
    expect(chosen(doc)).toEqual(["Beta"]);
    expect(active(doc)).toBe(boxes(doc)[1]);
    press(active(doc), "Delete");
    expect(doc.getElementById("selection-count")!.textContent).toBe("0 selected");
    press(active(doc), "Delete");
    expect(boxes(doc)[1].checked).toBe(false);
    press(active(doc), "/");
    expect(active(doc)).toBe(field(doc));
    expect(io.accept).not.toHaveBeenCalled();
  });

  it("cycles with F6 among the field, the results and the selection, and jumps to the page", async () => {
    const { doc } = await open([]);
    await search(doc, FOUND);
    field(doc).focus();
    press(field(doc), "F6");
    expect(active(doc)).toBe(boxes(doc)[0]);
    press(active(doc), "p"); // not selected: there is no page to give
    expect(active(doc)).toBe(boxes(doc)[0]);
    press(active(doc), "Enter");
    boxes(doc)[1].focus();
    press(active(doc), "Enter");
    press(active(doc), "F6");
    expect(active(doc)).toBe(rows(doc)[0].querySelector(".citation-detail-remove"));
    press(active(doc), "F6");
    expect(active(doc)).toBe(field(doc));
    press(field(doc), "F6", { shiftKey: true });
    expect(active(doc)).toBe(rows(doc)[0].querySelector(".citation-detail-remove"));
    boxes(doc)[0].focus();
    press(active(doc), "p");
    expect(active(doc)).toBe(rows(doc)[0].querySelector(".locator-input"));
    field(doc).focus();
    press(field(doc), "F2");
    expect(active(doc)).toBe(rows(doc)[1].querySelector(".locator-input"));
    // Plain keys and arrows are text there
    for (const k of ["p", "/", "Delete", "ArrowUp"]) expect([k, press(active(doc), k).defaultPrevented]).toEqual([k, false]);
  });

  it("removes a selected reference with Delete and goes on from its neighbour", async () => {
    const { doc } = await open([]);
    await search(doc, FOUND);
    for (const b of boxes(doc)) b.click();
    rows(doc)[1].querySelector<HTMLElement>(".citation-detail-remove")!.focus();
    press(active(doc), "Delete");
    press(active(doc), "Delete", { repeat: true });
    expect(chosen(doc)).toEqual(["Alpha", "Gamma"]);
    expect(title(active(doc))).toBe("Gamma");
  });

  it("moves the new references with Alt and the arrows, never those already cited", async () => {
    const { doc, io } = await open([{ id: 1 }, { id: 2 }]);
    await search(doc, FOUND);
    for (const b of boxes(doc).slice(2)) b.click();
    const up = (i: number) => { rows(doc)[i].querySelector<HTMLElement>(".citation-detail-remove")!.focus(); press(active(doc), "ArrowUp", { altKey: true }); };
    up(1); // an existing one
    up(2); // the first new one has nowhere to go
    expect(chosen(doc)).toEqual(["First", "Second", "Alpha", "Beta", "Gamma"]);
    up(4);
    expect(chosen(doc)).toEqual(["First", "Second", "Alpha", "Gamma", "Beta"]);
    expect(title(active(doc))).toBe("Gamma");
    expect(commandWindow().isPristine).toBe(false);
    shiftEnter(active(doc));
    await tick();
    expect(sent(io)).toEqual([1, 2, 11, 13, 12]);
  });

  const twoNew = async (doc: Document) => {
    await search(doc, FOUND);
    for (const b of boxes(doc).slice(-3, -1)) b.click();
    rows(doc)[rows(doc).length - 1].querySelector<HTMLElement>(".citation-detail-remove")!.focus();
    press(active(doc), "ArrowUp", { altKey: true });
  };

  it.each([
    ["a new citation of a sorting style", [], {}, true, true, [12, 11]],
    ["a style that does not sort", [], {}, false, undefined, [12, 11]],
    ["an unsorted citation being edited", [{ id: 1 }], { unsorted: true }, true, true, [1, 12, 11]],
    ["a sorted citation being edited, which is left alone", [{ id: 1 }], {}, true, undefined, [1, 11, 12]],
  ] as const)("tells Zotero the order was chosen: %s", async (_name, items, properties, sortable, unsorted, order) => {
    const { doc, io } = await open(clone(items), { sortable, citation: { citationItems: clone(items), properties: { ...properties } } });
    await twoNew(doc);
    shiftEnter(active(doc));
    await tick();
    expect(sent(io)).toEqual(order);
    expect(io.citation.properties.unsorted).toBe(unsorted);
  });

  it("leaves the citation's properties alone when nothing was moved, or Zotero refused", async () => {
    const { doc, io } = await open([], { citation: { citationItems: [], properties: {} } });
    await search(doc, FOUND);
    boxes(doc)[0].click();
    io.accept.mockImplementationOnce(() => { throw new Error("refused"); });
    shiftEnter(field(doc));
    await tick();
    boxes(doc)[1].click();
    rows(doc)[1].querySelector<HTMLElement>(".citation-detail-remove")!.focus();
    press(active(doc), "ArrowUp", { altKey: true });
    io.accept.mockImplementationOnce(() => { throw new Error("refused"); });
    shiftEnter(active(doc));
    await tick();
    expect(io.citation.properties).toEqual({});
  });

  it("asks for a second Escape before discarding two chosen references", async () => {
    const { doc, win } = await open([{ id: 1 }]);
    await search(doc, FOUND);
    for (const b of boxes(doc).slice(1, 3)) b.click();
    press(field(doc), "Escape");
    expect(win.closed).toBe(false);
    expect(doc.getElementById("selection-count")!.textContent).toBe("Press Esc again to discard 2 references");
    press(field(doc), "Escape", { repeat: true });
    expect(win.closed).toBe(false);
    press(field(doc), "Escape");
    expect(win.closed).toBe(true);
  });

  it("closes at the first Escape with one choice besides the citation", async () => {
    const { doc, win } = await open([{ id: 1 }, { id: 2 }]);
    await search(doc, FOUND);
    boxes(doc)[2].click();
    press(field(doc), "Escape");
    expect(win.closed).toBe(true);
  });

  it("brings back with Ctrl+Z what was removed, in its place and with its page", async () => {
    const { doc } = await open([]);
    await search(doc, FOUND);
    for (const b of boxes(doc)) b.click();
    type(rows(doc)[0].querySelector(".locator-input"), "9");
    rows(doc)[0].querySelector<HTMLElement>(".citation-detail-remove")!.focus();
    press(active(doc), "Delete");
    press(active(doc), "z", { ctrlKey: true });
    expect(chosen(doc)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect((rows(doc)[0].querySelector(".locator-input") as HTMLInputElement).value).toBe("9");
    expect(boxes(doc)[0].checked).toBe(true);
    expect(title(active(doc))).toBe("Alpha");
    // In a text field the key is the field's own
    field(doc).focus();
    expect(press(field(doc), "z", { ctrlKey: true }).defaultPrevented).toBe(false);
  });

  it("takes F1 and Alt+D, and goes to the page with Alt+P", async () => {
    const { doc } = await open([{ id: 1 }]);
    field(doc).focus();
    expect(press(field(doc), "d", { altKey: true, code: "KeyD" }).defaultPrevented).toBe(true);
    expect(press(field(doc), "F1").defaultPrevented).toBe(true);
    press(doc.getElementById("shortcut-help")!, "Escape");
    press(field(doc), "π", { altKey: true, code: "KeyP" });
    expect(active(doc)).toBe(rows(doc)[0].querySelector(".locator-input"));
  });

  it("keeps the row under the keyboard where it is when the list is drawn again", async () => {
    const { doc, win } = await open([]);
    // jsdom has no layout: a card is as low as its place in the list
    Object.defineProperty(win.HTMLElement.prototype, "offsetTop", { get() { return [...(this.parentElement?.children ?? [])].indexOf(this) * 100; } });
    await search(doc, FOUND);
    const list = doc.getElementById("results-container")!;
    list.scrollTop = 50;
    boxes(doc)[1].focus();
    doc.getElementById("sort-dir-btn")!.click();
    doc.getElementById("sort-dir-btn")!.click();
    expect(list.scrollTop).toBe(50);
    expect(title(active(doc))).toBe("Beta");
  });
});

describe("The Edit panel on an XHTML page", () => {
  it("takes Shift+Enter in its abstract as a new line, neither saving nor inserting", async () => {
    const saveTx = vi.fn(async () => {});
    library[9] = { ...libraryItem(9, "Nine"), saveTx, setField: vi.fn(), setCreators: vi.fn() };
    const { doc, io } = await open([{ id: 9 }]);
    [...doc.querySelectorAll<HTMLElement>(".existing-item-card button")].find(b => b.textContent === "Edit")!.click();
    const text = doc.querySelector(".edit-overlay textarea")!;
    expect(shiftEnter(text).defaultPrevented).toBe(false);
    press(text, "Enter");
    await tick();
    expect(doc.querySelector(".edit-overlay")).not.toBeNull();
    expect(saveTx).not.toHaveBeenCalled();
    expect(io.accept).not.toHaveBeenCalled();
    delete library[9];
  });
});

describe("What the dialog shows and says", () => {
  const FOUND = [{ id: "crossref:a", title: "Alpha", _newId: 11 }, { id: "crossref:b", title: "Beta", _newId: 12 }];
  const keydown = (target: Element, key: string) => {
    const e = new (target.ownerDocument.defaultView as any).KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    target.dispatchEvent(e);
    return e;
  };
  const chosen = (doc: Document) => rows(doc).map(r => r.querySelector(".citation-detail-title")!.textContent);
  const status = (doc: Document) => doc.getElementById("results-count")!.textContent;

  it("names the key on the button that inserts, and hides the chip without a document context", async () => {
    const { doc } = await open([]);
    expect(doc.getElementById("add-cite-btn")!.textContent).toBe("Insert (Shift+Enter)");
  });

  it("counts the year buttons from the current year", async () => {
    const { doc } = await open([]);
    const year = new Date().getFullYear();
    const buttons = [...doc.querySelectorAll<HTMLElement>(".year-btn")];
    expect(buttons.map(b => Number(b.dataset.year))).toEqual([0, 1, 2, 5, 10, 15].map(n => year - n));
    expect(buttons[0].textContent).toBe("Since " + year);
    buttons[1].click();
    expect(buttons.map(b => b.getAttribute("aria-pressed"))).toEqual(["false", "true", "false", "false", "false", "false"]);
  });

  it("lists the keys on F1 without leaving the citation; Escape closes only the list", async () => {
    const { doc, win } = await open([]);
    field(doc).focus();
    keydown(field(doc), "?");
    expect(doc.getElementById("shortcut-help")).toBeNull();
    keydown(field(doc), "F1");
    const help = doc.getElementById("shortcut-help")!;
    expect(help.textContent).toContain("Shift+Enter, Ctrl+Enter");
    keydown(help, "Escape");
    expect(doc.getElementById("shortcut-help")).toBeNull();
    expect(win.closed).toBe(false);
    expect(doc.activeElement).toBe(field(doc));
  });

  it("moves a selected reference with its buttons and says where it went", async () => {
    const { doc, io } = await open([]);
    for (const card of await search(doc, FOUND)) choose(card);
    expect(chosen(doc)).toEqual(["Alpha", "Beta"]);
    const up = rows(doc)[1].querySelector<HTMLElement>('.citation-detail-move[data-step="-1"]')!;
    expect(up.getAttribute("aria-label")).toBe("Move up: Beta");
    up.click();
    expect(chosen(doc)).toEqual(["Beta", "Alpha"]);
    expect(doc.getElementById("announce")!.textContent).toBe("Moved to position 1 of 2");
    expect(doc.activeElement?.getAttribute("aria-label")).toBe("Move up: Beta");
    expect(doc.activeElement?.getAttribute("aria-disabled")).toBe("true");
    await cite(doc);
    expect(io.citation.citationItems.map((i: any) => i.id)).toEqual([12, 11]);
  });

  it("leaves the text selected after ticking a result for the user", async () => {
    const { doc } = await open([]);
    field(doc).focus();
    await search(doc, [FOUND[0]]);
    expect([field(doc).selectionStart, field(doc).selectionEnd]).toEqual([0, "query".length]);
  });

  it("names the sources still out before any of them has a result", async () => {
    const { doc } = await open([]);
    vi.mocked(orchestrateSearch).mockImplementationOnce((async (_o: unknown, progress: any) => {
      progress({ papers: [], totalCount: 0, sourceCounts: {}, errors: [], pending: ["PubMed", "OpenAIRE"], unconfigured: ["CourtListener"] });
      return new Promise(() => {});
    }) as any);
    await search(doc, []);
    expect(status(doc)).toBe("still searching: PubMed, OpenAIRE");
    const badge = (source: string) => doc.querySelector(`.tab[data-source="${source}"] .badge`)!.textContent;
    expect([badge("PubMed"), badge("OpenAIRE"), badge("CourtListener"), badge("CrossRef")]).toEqual(["\u2026", "\u2026", "\u2013", "0"]);
  });

  it("does not let the token note hide a source that failed", async () => {
    const { doc } = await open([]);
    vi.mocked(orchestrateSearch).mockImplementationOnce(async () => ({ papers: [], totalCount: 0, sourceCounts: {}, searchTimeMs: 1,
      errors: [{ source: "PubMed", error: "HTTP 503" }], unconfigured: ["CourtListener"] }) as any);
    await search(doc, []);
    expect(status(doc)).toContain("Incomplete search (PubMed: ");
  });

  it("tells a report from an article and names each checkbox", async () => {
    const { doc } = await open([]);
    const [card] = await search(doc, [{ ...FOUND[0], itemType: "report", isbn: "9780306406157" }, FOUND[1]]);
    expect([...card.querySelectorAll(".result-badge")].map(b => b.textContent)).toEqual(["Report"]);
    expect(box(card).getAttribute("aria-label")).toBe("Select: Alpha");
    expect(status(doc)).toBe("2 results");
  });
});

describe("A page typed after the search", () => {
  const A = { id: "crossref:a", title: "Alpha", doi: "10.1234/abc" }, B = { id: "crossref:b", title: "Beta", doi: "10.1234/abd" };
  const field = (doc: Document) => doc.getElementById("search-input") as HTMLInputElement;
  const chip = (doc: Document) => doc.getElementById("page-chip")!;
  const pages = (doc: Document) => rows(doc).map(r => (r.querySelector(".locator-input") as HTMLInputElement).value);
  const insert = async (doc: Document) => {
    field(doc).dispatchEvent(new (doc.defaultView as any).KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
    await tick();
  };
  /** As the browser reports it: over the whole text or in a part of it */
  function enter(doc: Document, value: string, inputType = "insertText", whole = false) {
    const input = field(doc), E = (doc.defaultView as any).InputEvent;
    input.setSelectionRange(whole ? 0 : input.value.length, input.value.length);
    input.dispatchEvent(new E("beforeinput", { bubbles: true, inputType }));
    input.value = value;
    input.dispatchEvent(new E("input", { bubbles: true, inputType }));
  }

  it("is not searched for, goes to the reference found and into the citation", async () => {
    const { doc, io } = await open([]);
    enter(doc, "pop alpha p. 45");
    expect(chip(doc).textContent).toBe("Page 45: for the next reference you choose");
    await search(doc, [A], "pop alpha p. 45");
    expect(vi.mocked(orchestrateSearch).mock.calls.at(-1)![0].query).toBe("pop alpha");
    expect(pages(doc)).toEqual(["45"]);
    expect(chip(doc).hidden).toBe(true);
    await insert(doc);
    expect(io.citation.citationItems[0]).toMatchObject({ locator: "45", label: "page" });
  });

  it("goes to one reference only: the first chosen, and to another when that is unticked", async () => {
    const { doc } = await open([]);
    enter(doc, "pop p. 45");
    const [a, b] = await search(doc, [A, B], "pop p. 45");
    box(a).click(); box(b).click();
    expect(pages(doc)).toEqual(["45", ""]);
    box(a).click(); box(b).click(); box(b).click();
    expect(pages(doc)).toEqual(["45"]);
  });

  it("follows the text at Enter or at insertion, never while it is being erased", async () => {
    const { doc, io } = await open([]);
    await search(doc, [A], "alpha");
    enter(doc, "alpha p. 45");
    expect(pages(doc)).toEqual([""]);
    expect(chip(doc).textContent).toContain("Page 45: for \u201cAlpha");
    await search(doc, [A], "alpha p. 45");
    expect(pages(doc)).toEqual(["45"]);
    for (const text of ["alpha p. 4", "alpha p. ", "alpha", "alp"]) enter(doc, text, "deleteContentBackward");
    expect(pages(doc)).toEqual(["45"]);
    enter(doc, "alpha p. 47");
    await insert(doc);
    expect(io.citation.citationItems[0]).toMatchObject({ locator: "47" });
  });

  it("stays with its reference when the next search replaces the text, also through the same words", async () => {
    const { doc } = await open([]);
    enter(doc, "alpha p. 45");
    await search(doc, [A], "alpha p. 45");
    enter(doc, "alpha", "insertText", true);
    enter(doc, "alpha beta p. 7");
    await search(doc, [B], "alpha beta p. 7");
    expect(pages(doc)).toEqual(["45", "7"]);
  });

  it.each([true, false])("another page for another result of the same search: each keeps its own (Enter between: %s)", async again => {
    const { doc, io } = await open([]);
    enter(doc, "pop p. 45");
    let [a, b] = await search(doc, [A, B], "pop p. 45");
    box(a).click();
    enter(doc, "pop p. 12");
    if (again) [a, b] = await search(doc, [A, B], "pop p. 12");
    else field(doc).dispatchEvent(new (doc.defaultView as any).Event("change", { bubbles: true }));
    expect(pages(doc)).toEqual(["12"]);
    box(b).click();
    expect(pages(doc)).toEqual(["45", "12"]);
    await insert(doc);
    expect(io.citation.citationItems.map((i: any) => i.locator)).toEqual(["45", "12"]);
  });

  it.each([
    ["10.1234/abc p. 3", "10.1234/abc p. 3", "3"],
    ["https://doi.org/10.1234/abc pp. 3-5", "10.1234/abc pp. 3-5", "3-5"],
    ["Pop A. Alpha. J 2018;3:45. doi:10.1234/abc", "10.1234/abc", ""],
  ])("a real paste in the empty field: %s", async (text, left, page) => {
    const { doc, io } = await open([]);
    state.papers = [{ authors: [], year: 2020, isOpenAccess: false, sources: ["CrossRef"], ...A }] as any;
    const e = new (doc.defaultView as any).Event("paste", { bubbles: true, cancelable: true });
    e.clipboardData = { getData: (type: string) => type === "text/plain" ? text : "" };
    field(doc).dispatchEvent(e);
    await tick(); await tick();
    expect(field(doc).value).toBe(left);
    expect(vi.mocked(orchestrateSearch).mock.calls.at(-1)![0].query).toBe("10.1234/abc");
    expect(pages(doc)).toEqual([page]);
    await insert(doc);
    expect(io.citation.citationItems[0].locator ?? "").toBe(page);
  });

  const ISBN = ["9783161484100 p. 45", "978-3-16-148410-0 p. 45", "ISBN 978-3-16-148410-0 p. 45", "ISBN-13: 978-3-16-148410-0 p. 45", "978 3 16 148410 0, pag. 45"];
  it.each(ISBN.flatMap(text => [[text, true], [text, false]] as const))("goes with an ISBN: %s, pasted: %s", async (text, pasted) => {
    const { doc, io } = await open([]);
    const book = { id: "ol:a", title: "Alpha", isbn: "9783161484100", itemType: "book" };
    if (pasted) {
      state.papers = [{ authors: [], year: 2020, isOpenAccess: false, sources: ["OpenLibrary"], ...book }] as any;
      const e = new (doc.defaultView as any).Event("paste", { bubbles: true, cancelable: true });
      e.clipboardData = { getData: (type: string) => type === "text/plain" ? text : "" };
      field(doc).dispatchEvent(e);
      if (!e.defaultPrevented) { enter(doc, text, "insertFromPaste", true); (doc.getElementById("search-btn") as any).click(); }
      await tick(); await tick();
    } else {
      enter(doc, text);
      await search(doc, [book], text);
    }
    expect(pages(doc)).toEqual(["45"]);
    await insert(doc);
    expect(io.citation.citationItems[0]).toMatchObject({ locator: "45", label: "page" });
  });

  it("Enter opens the list for typed identifiers, and does not also press the button focused in it", async () => {
    const { doc } = await open([]);
    enter(doc, "10.1234/abc 10.1234/abd");
    const press = (el: Element, repeat = false) => {
      const e = new (doc.defaultView as any).KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
      el.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(press(field(doc))).toBe(true);
    expect((doc.getElementById("bulk-panel") as any).hidden).toBe(false);
    expect(doc.activeElement).not.toBe(field(doc));
    expect(press(doc.activeElement!, true)).toBe(true);
    // A second Enter, pressed apart: nothing under it to press or untick
    press(doc.activeElement!);
    expect((doc.getElementById("bulk-panel") as any).hidden).toBe(false);
    expect(doc.activeElement!.matches("button, input, summary")).toBe(false);
  });

  /** A paste over the whole field, as the browser does it when the add-on leaves it alone */
  async function pasteAll(doc: Document, text: string) {
    const e = new (doc.defaultView as any).Event("paste", { bubbles: true, cancelable: true });
    e.clipboardData = { getData: (type: string) => type === "text/plain" ? text : "" };
    field(doc).dispatchEvent(e);
    if (!e.defaultPrevented) { enter(doc, text, "insertFromPaste", true); (doc.getElementById("search-btn") as any).click(); }
    await tick(); await tick();
  }
  const WORK = { authors: [], year: 2020, isOpenAccess: false, sources: ["CrossRef"], ...A, pmid: "33782057", pmcid: "PMC7654321" };
  const locator = (doc: Document) => rows(doc)[0].querySelector(".locator-input") as HTMLInputElement;
  const NAMES = ["10.1234/abc", "https://doi.org/10.1234/abc", "PMID: 33782057", "PMC7654321"];

  it.each(NAMES)("goes to the work already chosen without one, named by %s", async (name) => {
    const { doc, io } = await open([]);
    await search(doc, [WORK], "alpha");
    expect(pages(doc)).toEqual([""]);
    await pasteAll(doc, name + " p. 45");
    expect(pages(doc)).toEqual(["45"]);
    await insert(doc);
    expect(io.citation.citationItems).toHaveLength(1);
    expect(io.citation.citationItems[0]).toMatchObject({ locator: "45", label: "page" });
  });

  it.each(NAMES)("is replaced by the one of the same work given next, named by %s", async (name) => {
    const { doc } = await open([]);
    state.papers = [WORK] as any;
    await pasteAll(doc, name + " p. 45");
    expect(pages(doc)).toEqual(["45"]);
    await pasteAll(doc, name + " p. 46");
    expect(pages(doc)).toEqual(["46"]);
    // The name alone says nothing about the page
    await pasteAll(doc, name);
    expect(pages(doc)).toEqual(["46"]);
  });

  it.each(NAMES)("does not replace the one typed in the list, for a work named by %s", async (name) => {
    const { doc } = await open([]);
    state.papers = [WORK] as any;
    await pasteAll(doc, name + " p. 45");
    type(locator(doc), "99");
    await pasteAll(doc, name + " p. 46");
    expect(pages(doc)).toEqual(["99"]);
  });

  it("stays with its work when the next identifier names another", async () => {
    const { doc } = await open([]);
    state.papers = [WORK] as any;
    await pasteAll(doc, "10.1234/abc p. 45");
    state.papers = [{ ...WORK, ...B, pmid: undefined, pmcid: "PMC1" }] as any;
    await pasteAll(doc, "10.1234/abd p. 7");
    expect(pages(doc)).toEqual(["45", "7"]);
  });

  it("goes to the chosen work also when it is inserted without a new search", async () => {
    const { doc, io } = await open([]);
    await search(doc, [WORK], "alpha");
    enter(doc, "10.1234/abc p. 45", "insertText", true);
    await insert(doc);
    expect(io.citation.citationItems.map((c: any) => c.locator)).toEqual(["45"]);
  });

  it.each([["consent p. 45", "45"], ["consent", ""]])("erased from the text, gives way to what the work had: %s", async (words, had) => {
    const { doc } = await open([]);
    enter(doc, words);
    await search(doc, [WORK], words);
    enter(doc, "10.1234/abc p. 46", "insertText", true);
    await search(doc, [WORK], "10.1234/abc p. 46");
    expect(pages(doc)).toEqual(["46"]);
    enter(doc, "10.1234/abc", "deleteContentBackward");
    await search(doc, [WORK], "10.1234/abc");
    expect(pages(doc)).toEqual([had]);
    enter(doc, "10.1234/abc p. 47");
    await search(doc, [WORK], "10.1234/abc p. 47");
    expect(pages(doc)).toEqual(["47"]);
  });

  it.each([["consent p. 45", true], ["consent p. 45", false], ["consent", true], ["consent", false]] as const)(
    "erased, gives way to the one just before it, also when another search stood between: %s, pasted: %s", async (words, paste) => {
    const { doc } = await open([]);
    enter(doc, words);
    await search(doc, [WORK], words);
    const next = async (text: string, papers: any[]) => {
      state.papers = papers;
      if (paste) return pasteAll(doc, text);
      enter(doc, text, "insertText", true);
      await search(doc, papers, text);
    };
    await next("10.1234/abc p. 46", [WORK]);
    await next("zeta", []);
    await next("10.1234/abc p. 47", [WORK]);
    expect(pages(doc)).toEqual(["47"]);
    enter(doc, "10.1234/abc", "deleteContentBackward");
    await search(doc, [WORK], "10.1234/abc");
    expect(pages(doc)).toEqual(["46"]);
  });

  it.each(["", "p. 44", "p. 45"])("erased after a paste over the whole text, gives way to the one pasted before: first %s", async (first) => {
    const { doc } = await open([]);
    state.papers = [WORK] as any;
    await pasteAll(doc, ("10.1234/abc " + first).trim());
    await pasteAll(doc, "10.1234/abc p. 45");
    await pasteAll(doc, "10.1234/abc p. 46");
    enter(doc, "10.1234/abc", "deleteContentBackward");
    await search(doc, [WORK], "10.1234/abc");
    expect(pages(doc)).toEqual(["45"]);
  });

  it("follows the text after it reached the chosen work", async () => {
    const { doc } = await open([]);
    await search(doc, [WORK], "alpha");
    await pasteAll(doc, "10.1234/abc p. 45");
    enter(doc, "10.1234/abc p. 4");
    enter(doc, "10.1234/abc p. 47");
    await search(doc, [WORK], "10.1234/abc p. 47");
    expect(pages(doc)).toEqual(["47"]);
  });

  const book = (id: string, title: string, more = {}) =>
    ({ authors: [], year: 2020, isOpenAccess: false, sources: ["OpenLibrary"], id, title, isbn: "9783161484100", itemType: "book", ...more });

  it.each(["iota", "iota p. 12"])("of a book does not go to its chapter, chosen by %s", async (words) => {
    const { doc } = await open([]);
    enter(doc, words);
    await search(doc, [book("z:chapter", "Iota chapter", { itemType: "bookSection" })], words);
    const before = pages(doc);
    state.papers = [book("z:book", "Handbook of tests"), book("z:chapter", "Iota chapter", { itemType: "bookSection" })] as any;
    await pasteAll(doc, "978-3-16-148410-0 p. 45");
    expect(pages(doc)).toEqual(before);
    const card = [...doc.querySelectorAll("#results-container .result-card")].find(c => c.textContent!.includes("Handbook"))!;
    box(card).click();
    expect(pages(doc)).toEqual([...before, "45"]);
  });

  it("goes to the volume ticked, not to the one chosen before under the same ISBN", async () => {
    const { doc } = await open([]);
    await search(doc, [book("z:1", "Handbook: theory", { volume: "1" })], "handbook theory");
    state.papers = [book("z:1", "Handbook: theory", { volume: "1" }), book("z:2", "Handbook: practice", { volume: "2" })] as any;
    await pasteAll(doc, "978-3-16-148410-0 p. 45");
    expect(pages(doc)).toEqual([""]);
    box([...doc.querySelectorAll("#results-container .result-card")].find(c => c.textContent!.includes("practice"))!).click();
    expect(pages(doc)).toEqual(["", "45"]);
  });

  it.each(["978-3-16-148410-0", "9783161484100", "316148410X", "3-16-148410-X"])("goes to the book already chosen, its ISBN only pasted: %s", async (isbn) => {
    const { doc } = await open([]);
    await search(doc, [book("z:book", "Handbook of tests")], "handbook");
    state.papers = [book("z:book", "Handbook of tests")] as any;
    const e = new (doc.defaultView as any).Event("paste", { bubbles: true, cancelable: true });
    e.clipboardData = { getData: (type: string) => type === "text/plain" ? isbn + " p. 45" : "" };
    field(doc).select();
    field(doc).dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    await tick(); await tick();
    expect(pages(doc)).toEqual(["45"]);
  });

  it("goes to the book already chosen, named by its ISBN", async () => {
    const { doc } = await open([]);
    await search(doc, [book("z:book", "Handbook of tests")], "handbook");
    state.papers = [book("z:book", "Handbook of tests")] as any;
    await pasteAll(doc, "978-3-16-148410-0 p. 45");
    expect(pages(doc)).toEqual(["45"]);
  });

  it("is not guessed when two chosen volumes share the ISBN", async () => {
    const { doc } = await open([]);
    const volume = (id: string, title: string) => ({ authors: [], year: 2020, isOpenAccess: false, sources: ["OpenLibrary"], id, title, isbn: "9783161484100", itemType: "book" });
    for (const card of await search(doc, [volume("ol:1", "Volume one"), volume("ol:2", "Volume two")], "volume")) box(card).click();
    await pasteAll(doc, "ISBN 978-3-16-148410-0 p. 45");
    expect(pages(doc)).toEqual(["", ""]);
  });

  it("goes to one reference when the text comes back to its first page", async () => {
    const { doc } = await open([]);
    const left = () => field(doc).dispatchEvent(new (doc.defaultView as any).Event("change", { bubbles: true }));
    enter(doc, "pop p. 45");
    const [a, b] = await search(doc, [A, B], "pop p. 45");
    box(a).click();
    enter(doc, "pop p. 12"); left();
    expect(pages(doc)).toEqual(["12"]);
    enter(doc, "pop p. 45"); left();
    box(b).click();
    expect(pages(doc)).toEqual(["45", ""]);
    box(b).click(); enter(doc, "pop p. 12"); left(); enter(doc, "pop p. 45"); // not left: nothing follows the text yet
    box(b).click();
    expect(pages(doc)).toEqual(["45", ""]);
    box(b).click(); enter(doc, "pop p. 7"); box(b).click();
    expect(pages(doc)).toEqual(["45", "7"]);
  });

  it("stays with the first reference when it is erased for the second", async () => {
    const { doc } = await open([]);
    const left = () => field(doc).dispatchEvent(new (doc.defaultView as any).Event("change", { bubbles: true }));
    enter(doc, "pop p. 45");
    const [a, b] = await search(doc, [A, B], "pop p. 45");
    box(a).click();
    enter(doc, "pop", "deleteContentBackward"); left();
    expect(pages(doc)).toEqual([""]);
    box(b).click();
    expect(pages(doc)).toEqual(["45", ""]);
    left();
    expect(pages(doc)).toEqual(["45", ""]);
    box(b).click(); enter(doc, "pop p. 12"); left(); box(b).click();
    expect(pages(doc)).toEqual(["45", "12"]);
  });

  it("stays with the first reference also when the field was not left before the second is ticked", async () => {
    const { doc, io } = await open([]);
    enter(doc, "pop p. 45");
    const [a, b] = await search(doc, [{ ...A, _newId: 501 }, { ...B, _newId: 502 }], "pop p. 45");
    box(a).click();
    enter(doc, "pop", "deleteContentBackward");
    box(b).click();
    await insert(doc);
    expect(io.citation.citationItems.map((i: any) => i.locator ?? "")).toEqual(["45", ""]);
  });

  it("is not made by shortening a pasted reference, but by typing over it", async () => {
    const { doc } = await open([]);
    const reference = "Pop A. Alpha. Springer, pp. 45-67.";
    enter(doc, reference, "insertFromPaste", true);
    for (let n = 1; n <= 6; n++) {
      enter(doc, reference.slice(0, -n), "deleteContentBackward");
      expect(chip(doc).hidden).toBe(true);
    }
    enter(doc, "Pop A. Alpha. Springer, pp. 47");
    expect(chip(doc).textContent).toContain("Page 47");
  });

  it("is taken from a pasted DOI or a few pasted words, not from a reference whose full stop is erased", async () => {
    const { doc } = await open([]);
    enter(doc, "10.1234/abc p. 3", "insertFromPaste", true);
    expect(chip(doc).textContent).toContain("Page 3");
    enter(doc, "pop alpha p. 45", "insertFromPaste", true);
    expect(chip(doc).textContent).toContain("Page 45");
    enter(doc, "Pop A. Alpha. Springer, pp. 45-67.", "insertFromPaste", true);
    enter(doc, "Pop A. Alpha. Springer, pp. 45-67", "deleteContentBackward");
    expect(chip(doc).hidden).toBe(true);
  });

  it("does not overwrite a page typed in the list", async () => {
    const { doc } = await open([]);
    enter(doc, "alpha p. 45");
    await search(doc, [A], "alpha p. 45");
    type(rows(doc)[0].querySelector(".locator-input"), "99");
    enter(doc, "alpha p. 46");
    await search(doc, [A], "alpha p. 46");
    expect(pages(doc)).toEqual(["99"]);
  });

  it("is not taken from a pasted reference, whose pages are those of the article", async () => {
    const { doc } = await open([]);
    enter(doc, "Pop, Alpha, Journal, pp. 45-52", "insertFromPaste");
    expect(chip(doc).hidden).toBe(true);
    await search(doc, [A], "Pop, Alpha, Journal, pp. 45-52");
    expect(pages(doc)).toEqual([""]);
    enter(doc, "Pop, Alpha, Journal, pp. 45-52 p. 47");
    expect(chip(doc).textContent).toContain("47");
  });

  it("works after a DOI, and goes with it when the DOI is corrected", async () => {
    const { doc } = await open([]);
    enter(doc, "10.1234/abc p. 3");
    await search(doc, [A], "10.1234/abc p. 3");
    expect([field(doc).value, ...pages(doc)]).toEqual(["10.1234/abc p. 3", "3"]);
    enter(doc, "10.1234/abd p. 3");
    await search(doc, [B], "10.1234/abd p. 3");
    expect(rows(doc)).toHaveLength(1);
    expect(rows(doc)[0].textContent).toContain("Beta");
    expect(pages(doc)).toEqual(["3"]);
  });

  it("leaves the pages of the citation being edited alone", async () => {
    const { doc } = await open([{ id: 1, locator: "5", label: "page" }]);
    enter(doc, "first p. 9");
    await search(doc, [{ ...A, title: "First", _zoteroItemId: 1 }], "first p. 9");
    expect(pages(doc)[0]).toBe("5");
  });
});

describe("The folded filters", () => {
  const button = (doc: Document) => doc.getElementById("filters-toggle")!;
  const alt = (doc: Document) => doc.activeElement!.dispatchEvent(
    new (doc.defaultView as any).KeyboardEvent("keydown", { key: "f", code: "KeyF", altKey: true, bubbles: true, cancelable: true }));

  it("say what is on, open with Alt+F or a click, and stay as they were left", async () => {
    const { doc } = await open([]);
    const panel = doc.getElementById("filters-panel")!;
    expect([panel.hidden, button(doc).textContent]).toEqual([true, "All sources \u25be"]);
    alt(doc);
    expect([panel.hidden, button(doc).getAttribute("aria-expanded"), state.filtersOpen]).toEqual([false, "true", true]);
    expect(panel.contains(doc.activeElement)).toBe(true);
    alt(doc);
    expect([panel.hidden, doc.activeElement!.id, state.filtersOpen]).toEqual([true, "search-input", false]);
    button(doc).click();
    expect(panel.hidden).toBe(false);
  });

  it("name every limit that hides results", async () => {
    const { doc } = await open([]);
    (doc.getElementById("src-pubmed") as any).click();
    expect(button(doc).textContent).toMatch(/^\d+ of \d+ sources/);
    expect(button(doc).classList.contains("active")).toBe(false);
    (doc.querySelector(".year-btn") as any).click();
    (doc.getElementById("oa-filter") as any).click();
    expect(button(doc).textContent).toContain("since " + new Date().getFullYear() + " \u00b7 open access");
    expect(button(doc).classList.contains("active")).toBe(true);
    type(doc.getElementById("adv-year"), "2015-2020");
    expect(button(doc).textContent).toContain("2015\u20132020");
  });
});
