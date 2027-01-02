import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaperResult } from "../src/modules/api/types";

const state = vi.hoisted(() => ({ online: {} as Record<string, any>, cited: new Set<string>(), library: [] as any[] }));

vi.mock("../src/modules/search-orchestrator", () => ({
  lookupIdentifiers: vi.fn(async (_kind: string, values: string[]) => new Map(values.map((v) => {
    const hit = state.online[v];
    return [v, hit === "fail" ? { results: [], failed: ["CrossRef"] } : { results: hit ?? [], failed: [] }];
  }))),
  orchestrateSearch: vi.fn(async () => ({ papers: [{ id: "t:1", title: "By text", authors: [], year: 2018, sources: ["CrossRef"] }], errors: [] })),
}));
vi.mock("../src/modules/api/zotero-local", () => ({
  getSearchableLibraryIDs: () => [1, 2],
  zoteroItemToPaperResult: (item: any) => ({ id: "zotero-local:" + item.id, _zoteroItemId: item.id, title: "Held " + item.id, authors: [], year: 2020, doi: item.doi, pmid: item.pmid, isbn: item.isbn, itemType: item.itemType, sources: ["Zotero"] }),
}));
vi.mock("../src/modules/document-context", () => ({
  currentDocumentContext: () => ({ status: "ready", itemIds: new Set(), find: (p: PaperResult) => state.cited.has(p.doi ?? "") ? {} : undefined }),
  onDocumentContextChange: () => () => {},
}));

import { findInLibrary, isList, setupBulk, type BulkHost } from "../src/modules/bulk-panel";
import { lookupIdentifiers, orchestrateSearch } from "../src/modules/search-orchestrator";
import { extractIdentifiers } from "../src/modules/utils/identifier-extractor";

const PAGE = readFileSync("addon/chrome/content/instantcite.xhtml", "utf8").replace(/<link[^>]*>/g, "");
const paper = (doi: string, more: Partial<PaperResult> = {}): PaperResult =>
  ({ id: "x:" + doi, title: "Work " + doi, authors: [{ name: "Ana Pop", lastName: "Pop" }], year: 2020, doi, isOpenAccess: false, sources: ["CrossRef"], ...more });
const tick = () => new Promise(r => setTimeout(r, 10));

let win: any, doc: Document, host: BulkHost & { selected: Map<string, PaperResult>; searched: string[]; edited: string[] };
let panel: ReturnType<typeof setupBulk>;

beforeEach(() => {
  state.online = {};
  state.cited.clear();
  state.library = [];
  vi.clearAllMocks();
  (globalThis as any).Zotero = {
    log: () => {},
    ItemFields: { getID: (n: string) => ({ DOI: 1, ISBN: 2, extra: 3, url: 4, title: 5 } as any)[n] },
    DB: { queryAsync: vi.fn(async () => state.library.flatMap(item => item.rows.map(([fieldID, value]: any) => ({ itemID: item.id, fieldID, value })))) },
    Items: {
      getAsync: async (ids: number[]) => ids.map(id => ({ ...state.library.find(i => i.id === id), isNote: () => false, isAttachment: () => false, isRegularItem: () => true })),
      loadDataTypes: async () => {},
    },
  };
  win = new JSDOM(PAGE, { contentType: "application/xhtml+xml" }).window;
  doc = win.document;
  const selected = new Map<string, PaperResult>();
  const searched: string[] = [], edited: string[] = [];
  host = {
    selected, searched, edited,
    isSelected: p => selected.has(p.id),
    select: (p, on) => { if (on) selected.set(p.id, p); else selected.delete(p.id); },
    givePage: vi.fn(),
    batch: change => change(),
    order: (papers) => {
      const kept = [...[...selected.values()].filter(p => !papers.some(o => o.id === p.id)), ...papers.filter(p => selected.has(p.id))]
        .map(p => [p.id, p] as const);
      selected.clear();
      for (const [k, p] of kept) selected.set(k, p);
    },
    searchText: (t) => { searched.push(t); panel.close(); },
    editText: (t) => { edited.push(t); panel.close(); },
    showBulk: vi.fn(),
    sources: () => ["Zotero", "CrossRef"],
  };
  panel = setupBulk(win, host);
});
afterEach(() => panel.close());

const input = () => doc.getElementById("search-input") as HTMLInputElement;
const paste = (text: string) => {
  const e = new win.Event("paste", { cancelable: true, bubbles: true });
  e.clipboardData = { getData: (type: string) => type === "text/plain" ? text : "" };
  input().dispatchEvent(e);
  return e.defaultPrevented;
};
/** What Windows does when another program holds the clipboard: nothing for the add-on, and then the text in the field */
const latePaste = (text: string, before = "") => {
  input().value = before;
  input().setSelectionRange(before.length, before.length);
  const held = paste("");
  input().value = before + text.replace(/\n/g, " ");
  const e = new win.Event("input", { bubbles: true });
  Object.assign(e, { inputType: "insertFromPaste", data: text });
  let searched = false;
  const other = () => { searched = true; };
  input().addEventListener("input", other);
  input().dispatchEvent(e);
  input().removeEventListener("input", other);
  return { held, searched };
};
const rows = () => [...doc.querySelectorAll<HTMLElement>(".bulk-row")];
const box = (i: number) => rows()[i].querySelector<HTMLInputElement>(".bulk-checkbox")!;
const named = (label: string) => [...doc.querySelectorAll<HTMLButtonElement>("#bulk-panel button")].find(b => b.textContent === label && !b.hidden)!;
const summary = () => [...doc.querySelectorAll(".bulk-count")].map(c => c.textContent).join(" · ");
const key = (el: Element | Window, name: string) => {
  const e = new win.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  el.dispatchEvent(e);
  return e;
};

describe("a page after an identifier that opens the list", () => {
  const given = async (start: () => void) => {
    const pages: any[] = [], select = host.select;
    host.select = (p, on, page) => { pages.push([on, page]); select(p, on); };
    state.online = { PMC7654321: [paper("10.1/a", { pmcid: "PMC7654321" } as any)], PMC7654322: [paper("10.1/b", { pmcid: "PMC7654322" } as any)] };
    start();
    await tick(); await tick();
    return pages;
  };
  it("goes with a pasted PMCID", async () => expect(await given(() => paste("PMC7654321 p. 45"))).toEqual([[true, "45"]]));
  it("goes with a typed PMCID", async () => expect(await given(() => panel.takeQuery("PMC7654321", "45"))).toEqual([[true, "45"]]));
  it("goes to the work selected before, and only once", async () => {
    host.selected.set("x:10.1/a", paper("10.1/a"));
    expect(await given(() => paste("PMC7654321 p. 45"))).toEqual([]);
    panel.refresh();
    expect(vi.mocked(host.givePage).mock.calls.map(([p, page]) => [p.doi, page])).toEqual([["10.1/a", "45"]]);
  });
  it("is not made up for a work selected before", async () => {
    host.selected.set("x:10.1/a", paper("10.1/a"));
    await given(() => paste("PMC7654321"));
    expect(host.givePage).not.toHaveBeenCalled();
  });
  it("goes to none of several", async () => {
    const pages = await given(() => paste("PMC7654321, PMC7654322 p. 45"));
    expect(pages).toEqual([[true, undefined], [true, undefined]]);
  });
});

describe("list mode", () => {
  it.each(["Informed consent in autopsy", "10.1000/abc", "https://doi.org/10.1000/abc", "ISBN 978-0-306-40615-7",
    "Smith JA, Jones B. A title of a study. J Test. 2019;1(2):3-4."])("leaves an ordinary paste alone: %s", (text) => {
    expect(paste(text)).toBe(false);
    expect(doc.getElementById("bulk-panel")!.hidden).toBe(true);
    expect(host.searched).toEqual([]);
  });

  it("looks up directly the one identifier that has words around it", () => {
    expect(paste("see this: doi 10.1000/abc please")).toBe(true);
    expect(host.searched).toEqual(["10.1000/abc"]);
    expect(isList(extractIdentifiers("PMC8005924"))).toBe(true);
    input().value = "as in PMID: 33782057 above";
    expect(panel.takeQuery(input().value)).toBe(false);
    expect(input().value).toBe("PMID: 33782057");
  });

  it("ticks the exact records in the order of the text and counts them", async () => {
    state.library = [{ id: 7, doi: "10.1000/bbb", rows: [[1, "https://doi.org/10.1000/BBB"]] }];
    state.online = { "10.1000/aaa": [paper("10.1000/aaa")], "10.1000/ddd": "fail" };
    state.cited.add("10.1000/bbb");
    expect(paste("10.1000/aaa\n10.1000/bbb\n10.1000/ccc\n10.1000/ddd\n10.1000/aaa")).toBe(true);
    await tick();
    expect([...host.selected.values()].map(p => p.doi)).toEqual(["10.1000/aaa", "10.1000/bbb"]);
    expect(rows().map(r => r.dataset.state)).toEqual(["online", "library", "missing", "failed"]);
    expect(summary()).toBe("4 identifiers · 1 duplicate removed · 1 in My Library · 1 found online · 1 missing · 1 failed");
    expect(rows()[1].textContent).toContain("Cited in this document");
    expect(box(0).checked).toBe(true);
    expect(input().value).toBe("");
    expect(vi.mocked(lookupIdentifiers).mock.calls[0][1]).toEqual(["10.1000/aaa", "10.1000/ccc", "10.1000/ddd"]);
  });

  it("keeps the user's untick, and a retry does not touch the rest", async () => {
    state.online = { "10.1000/aaa": [paper("10.1000/aaa")], "10.1000/bbb": "fail" };
    paste("10.1000/aaa 10.1000/bbb");
    await tick();
    box(0).click();
    state.online["10.1000/bbb"] = [paper("10.1000/bbb")];
    const first = rows()[0];
    (doc.querySelector(".bulk-actions button:nth-child(2)") as HTMLButtonElement).click();
    await tick();
    expect([...host.selected.keys()]).toEqual(["x:10.1000/bbb"]);
    expect(rows()[0]).toBe(first);
    expect(box(0).checked).toBe(false);
  });

  it("sends no sentence of the manuscript to a service, and says so by offering it", async () => {
    paste("Popescu et al. (2020), analizand 45 de cazuri nepublicate, au gasit altceva.\n\n10.1000/aaa\n10.1000/bbb");
    await tick();
    expect(orchestrateSearch).not.toHaveBeenCalled();
    expect(vi.mocked(lookupIdentifiers).mock.calls.flatMap(c => c[1])).toEqual(["10.1000/aaa", "10.1000/bbb"]);
    expect(named("Search 1 reference online")).toBeTruthy();
    named("Search online").click();
    await tick();
    expect(orchestrateSearch).toHaveBeenCalledTimes(1);
  });

  it("shows the words around an identifier before anything is sent", async () => {
    paste("In our 45 unpublished cases (10.1000/none) the outcome was different.\n10.1000/bbb");
    await tick();
    named("Edit as a search").click();
    expect(host.edited).toEqual(["In our 45 unpublished cases ( ) the outcome was different."]);
    expect(host.searched).toEqual([]);
    expect(orchestrateSearch).not.toHaveBeenCalled();
  });

  it("proposes the library item whose title stands in a reference, without ticking it", async () => {
    state.library = [{ id: 7, rows: [[5, "Medicina legala si bioetica"]] }, { id: 8, rows: [[5, "Bioetica"]] }];
    paste("Popescu, A. (2018) Medicina legal\u0103 \u0219i bioetic\u0103. Bucuresti: Editura Medicala.\n\n10.1000/aaa");
    await tick();
    expect(rows()[0].dataset.state).toBe("ambiguous");
    expect(rows()[0].querySelectorAll("input[type=radio]")).toHaveLength(1);
    expect(host.selected.size).toBe(0);
    expect(orchestrateSearch).not.toHaveBeenCalled();
  });

  it("ticks nothing of an ambiguous or unidentified reference until it is chosen", async () => {
    state.online = { "10.1000/aaa": [paper("10.1000/aaa")] };
    paste("Popescu, A. (2018) Medicina legala si bioetica. Bucuresti: Editura Medicala.\n\n10.1000/aaa");
    await tick();
    expect(rows().map(r => r.dataset.state)).toEqual(["missing", "online"]);
    expect(orchestrateSearch).not.toHaveBeenCalled();
    named("Search 1 reference online").click();
    await tick();
    expect(rows().map(r => r.dataset.state)).toEqual(["ambiguous", "online"]);
    expect([...host.selected.keys()]).toEqual(["x:10.1000/aaa"]);
    expect(vi.mocked(orchestrateSearch).mock.calls[0][0].sources).toEqual(["Zotero", "CrossRef"]);
    expect(box(0).disabled).toBe(true);
    rows()[0].querySelector<HTMLInputElement>("input[type=radio]")!.click();
    expect([...host.selected.keys()]).toEqual(["t:1", "x:10.1000/aaa"]);
    expect(box(0).checked).toBe(true);
  });

  it("cancels on the first Escape only, and leaves with the selection", async () => {
    let release!: () => void;
    vi.mocked(lookupIdentifiers).mockImplementationOnce(() => new Promise(r => { release = () => r(new Map()); }));
    state.library = [{ id: 7, doi: "10.1000/bbb", rows: [[1, "10.1000/bbb"]] }];
    paste("10.1000/aaa 10.1000/bbb");
    await tick();
    expect(doc.querySelector(".bulk-note")!.textContent).toContain("1 still searching");
    expect(key(win, "Escape").defaultPrevented).toBe(true);
    expect(rows().map(r => r.dataset.state)).toEqual(["cancelled", "library"]);
    release();
    await tick();
    expect(rows()[0].dataset.state).toBe("cancelled");
    expect(key(win, "Escape").defaultPrevented).toBe(false);
    panel.close();
    expect([...host.selected.keys()]).toEqual(["zotero-local:7"]);
    expect(host.showBulk).toHaveBeenLastCalledWith(false);
  });

  it("keeps the focus where Enter does nothing, before and after the answers", async () => {
    state.online = { "10.1000/aaa": [paper("10.1000/aaa")], "10.1000/bbb": [paper("10.1000/bbb")] };
    paste("10.1000/aaa 10.1000/bbb");
    const list = doc.querySelector(".bulk-list")!;
    for (let i = 0; i < 2; i++) {
      expect(doc.activeElement).toBe(list);
      key(list, "Enter");
      expect((doc.getElementById("bulk-panel") as any).hidden).toBe(false);
      await tick();
    }
    expect(host.selected.size).toBe(2);
    key(list, "ArrowDown");
    expect(doc.activeElement).toBe(box(0));
    key(box(0), "ArrowUp");
    expect(doc.activeElement).toBe(input());
  });

  it("moves between rows with the arrows and offers a text search for what is missing", async () => {
    paste("Smith JA, Jones B. A title of a study. J Test. 2019;1:3. doi:10.1000/aaa\n10.1000/bbb");
    await tick();
    expect(key(input(), "ArrowDown").defaultPrevented).toBe(true);
    key(doc.activeElement!, "ArrowDown");
    expect(rows()[1].contains(doc.activeElement)).toBe(true);
    rows()[0].querySelector<HTMLButtonElement>(".bulk-tool")!.click();
    expect(host.edited[0]).toContain("A title of a study");
  });

  it("finds by one query the DOI, PMID, PMCID and ISBN however they are stored", async () => {
    state.library = [
      { id: 1, doi: "10.1000/a", rows: [[3, "DOI: 10.1000/A"]] },
      { id: 2, pmid: "33782057", rows: [[3, "PMID: 33782057\nPMCID: PMC8005924"]] },
      { id: 3, isbn: "0-306-40615-2", itemType: "book", rows: [[2, "0-306-40615-2 978-3-16-148410-0"]] },
    ];
    const found = await findInLibrary([
      { kind: "DOI", value: "10.1000/a" }, { kind: "PMID", value: "33782057" },
      { kind: "PMCID", value: "PMC8005924" }, { kind: "ISBN", value: "9780306406157" }, { kind: "DOI", value: "10.1000/none" },
    ]);
    expect([...found.keys()].sort()).toEqual(["DOI:10.1000/a", "ISBN:9780306406157", "PMCID:pmc8005924", "PMID:33782057"]);
    expect(found.get("PMCID:pmc8005924")![0].pmcid).toBe("PMC8005924");
    expect((globalThis as any).Zotero.DB.queryAsync).toHaveBeenCalledTimes(1);
  });
});

describe("A paste the clipboard did not hand over", () => {
  it("opens the list when the text reaches the field, and is not searched as typed", () => {
    expect(latePaste("10.1234/a1\n10.1234/b2")).toEqual({ held: false, searched: false });
    expect(rows().length).toBe(2);
    expect(input().value).toBe("");
  });
  it("leaves ordinary words, and an identifier pasted after other words, to the search", () => {
    expect(latePaste("informed consent").searched).toBe(true);
    expect(latePaste("10.1234/a1", "consent ").searched).toBe(true);
    expect(rows().length).toBe(0);
    expect(input().value).toBe("consent 10.1234/a1");
  });
  it("finds the one identifier among words, and leaves a bare one to the search, which knows it", () => {
    expect(latePaste("as shown in doi:10.1000/abc, see there").searched).toBe(false);
    expect(host.searched).toEqual(["10.1000/abc"]);
    expect(latePaste("https://doi.org/10.1000/abc").searched).toBe(true);
    expect(rows().length).toBe(0);
  });
  it("does not take later typing for that paste", () => {
    paste("");
    input().value = "10.1234/a1 10.1234/b2";
    input().dispatchEvent(new win.Event("input", { bubbles: true }));
    expect(rows().length).toBe(0);
  });
});
