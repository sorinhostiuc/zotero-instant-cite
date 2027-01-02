/** Papers already in the library without authors: they get them only after a question, with a journal. */
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ papers: [] as any[], mode: "hybrid" }));
vi.mock("../src/modules/search-orchestrator", () => ({
  orchestrateSearch: vi.fn(async () => ({
    papers: state.papers, totalCount: state.papers.length, sourceCounts: {}, searchTimeMs: 1, errors: [],
  })),
}));
vi.mock("../src/modules/api/zotero-local", () => ({ searchZoteroLocal: vi.fn() }));
vi.mock("../src/modules/preferences", async (original) => ({
  ...(await original<any>()),
  isInterceptCitations: () => true, isAutoDownloadPDF: () => false,
  getPref: (name: string) => (name === "sources" ? "" : 1), setPref: vi.fn(),
  getDisabledSources: () => [], setDisabledSources: vi.fn(),
  getDefaultSort: () => "relevance", getDefaultSortDir: () => "desc",
  isLocalSearchEnabled: () => false, getMaxResults: () => 100,
  getAutoUpdateMode: () => state.mode,
  getSearchDialogWindowSize: () => ({ width: 1050, height: 800 }),
}));

import { openSearchDialog } from "../src/modules/search-dialog";
import { patchCitationDialog, unpatchCitationDialog } from "../src/modules/integration-patch";
import { __resetPersistentDialogWindowForTests } from "../src/modules/dialog-window-manager";
import { applyEntries, loadJournal, planRestore, type ItemPlan } from "../src/modules/change-journal";
import { chosenEntries, defaultTicks } from "../src/modules/review-dialog";
import { beginOperation } from "../src/modules/lifecycle";
import { addToZotero } from "../src/modules/zotero-bridge";
import { au, createItem, installFiles, installZotero } from "./meta-helpers";

const page = (name: string) => readFileSync(`addon/chrome/content/${name}`, "utf8").replace(/<link[^>]*>/g, "");
const PAGES: Record<string, string> = { "instantcite.xhtml": page("instantcite.xhtml"), "doifixer.xhtml": page("doifixer.xhtml") };
const URL_8 = "chrome://zotero/content/integration/citationDialog.xhtml";
const TITLES = ["Outcomes of hip fracture surgery in older adults", "Forensic pathology of blunt chest trauma", "Consent and autonomy in clinical research"];
const files = new Map<string, string>();
let library: any[];
let windows: any[];
let saves: number;
const tick = (ms = 15) => new Promise(r => setTimeout(r, ms));
const until = async (ok: () => unknown) => { for (let i = 0; i < 100 && !ok(); i++) await tick(20); expect(ok()).toBeTruthy(); };

function openWindow(parent: any, url: string) {
  const name = url.split("/").pop()!;
  const { window: win } = new JSDOM(PAGES[name], { contentType: "application/xhtml+xml", url: "http://localhost/" + name }) as any;
  let closed = false;
  Object.defineProperty(win, "closed", { get: () => closed });
  Object.assign(win, { page: name, askedBy: parent, focus: vi.fn(), resizeTo: vi.fn(), openDialog: (u: string, _: string, features: string) => Object.assign(openWindow(win, u), { features }) });
  win.close = vi.fn(() => { if (!closed) { closed = true; win.dispatchEvent(new win.Event("unload")); } });
  windows.push(win);
  setTimeout(() => win.dispatchEvent(new win.Event("load")), 0);
  return win;
}
function make(fields: Record<string, string>, id: number, creators: any[] = []): any {
  const item = createItem("journalArticle", fields, creators, id);
  item.saveTx = vi.fn(async () => { saves++; });
  return Object.assign(item, { key: "K" + id, libraryID: 1, clone: () => make({ ...item.fields }, 900 + id, item.getCreators()) });
}
const own = (n: number, fields: Record<string, string> = {}) => {
  const item = make({ title: TITLES[n], DOI: "10.1000/own." + n, date: "2020", ...fields }, n + 1);
  library.push(item);
  return item;
};
const paper = (n: number, o: Record<string, any> = {}) => ({
  id: "crossref:" + n, title: TITLES[n], doi: "10.1000/own." + n, year: 2020, authors: [au("Ionescu", "Ana"), au("Pop", "Dan")],
  isOpenAccess: false, sources: ["CrossRef"], ...o,
});
const NAMES = ["Ana Ionescu", "Dan Pop"];
const reviews = () => windows.filter(w => w.page === "doifixer.xhtml");
const button = (win: any, id: string) => win.document.getElementById(id);
const question = async () => { await until(() => reviews()[0] && button(reviews()[0], "doifix-apply").disabled === false); return reviews()[0]; };
const escape = (win: any) => win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape" }));
const DECLINE: Record<string, (win: any) => void> = {
  Cancel: win => button(win, "doifix-cancel").click(), X: win => button(win, "doifix-close").click(),
  Escape: escape, "closing the window": win => win.close(),
};

async function select(win: any, papers: any[]) {
  state.papers = papers;
  button(win, "search-input").value = "query";
  button(win, "search-btn").click();
  await tick(30);
  const boxes = [...win.document.querySelectorAll("#results-container .result-card .result-checkbox")] as any[];
  expect(boxes).toHaveLength(papers.length);
  boxes.forEach(b => { if (!b.checked) b.click(); }); // the only result is ticked already
}
async function standalone(papers: any[]) {
  openSearchDialog();
  await tick(30);
  const win = windows[windows.length - 1];
  await select(win, papers);
  return win;
}
async function citation(papers: any[]) {
  let done: () => void;
  const promise = new Promise<void>(r => { done = r; });
  const io: any = { citation: { citationItems: [], properties: {} }, sortable: true, promise, accept: vi.fn(() => done()) };
  io.cancel = vi.fn(() => { io.citation.citationItems = []; done(); });
  void (Zotero as any).Integration.displayDialog(URL_8, "", io, "citation");
  await tick(40);
  const win = windows[windows.length - 1];
  await select(win, papers);
  return { io, win };
}
const ids = (io: any) => io.citation.citationItems.map((i: any) => i.id);

beforeEach(() => {
  library = []; windows = []; saves = 0; state.papers = []; state.mode = "hybrid";
  files.clear();
  installZotero(library);
  installFiles(files);
  function Interface() {}
  Interface.prototype.addCitation = vi.fn(async () => {});
  const Z = (globalThis as any).Zotero;
  Z.Items.getByLibraryAndKey = (_: number, key: string) => library.find(i => i.key === key) || false;
  Z.Integration = { displayDialog: vi.fn(async () => {}), Interface, currentWindow: false };
  const main = { document: { getElementById: () => null }, openDialog: (url: string) => openWindow(main, url) };
  Z.getMainWindow = () => main;
  patchCitationDialog();
});
afterEach(async () => {
  for (const w of windows) w.close();
  await tick(120);
  unpatchCitationDialog();
  __resetPersistentDialogWindowForTests();
});

describe("Add to library, papers already there without authors", () => {
  for (const mode of ["silent", "hybrid", "preview"]) {
    it(`two papers, ${mode}: one question, written only after Apply, with a journal`, async () => {
      state.mode = mode;
      const items = [own(0), own(1)];
      const win = await standalone([paper(0), paper(1)]);
      button(win, "add-library-btn").click();
      const ask = await question();
      expect(ask.askedBy).toBe(win);
      expect(ask.features).toContain("dependent"); // never hidden behind the window that asks
      expect([saves, files.size]).toEqual([0, 0]);
      const rows = [...ask.document.querySelectorAll(".doifix-row > .doifix-check")] as any[];
      rows[1].click();
      button(ask, "doifix-apply").click();
      await until(() => ask.closed);
      expect(items.map(i => i.names())).toEqual([NAMES, []]);
      expect(reviews()).toHaveLength(1);
      expect(win.closed).toBe(false);

      const plans = planRestore(await loadJournal([...files.keys()][0]));
      await applyEntries("Restore", chosenEntries(plans, new Set(plans.flatMap(defaultTicks))), beginOperation());
      expect(items[0].names()).toEqual([]);
    });
  }

  for (const how of Object.keys(DECLINE)) {
    it(`${how} leaves the papers alone and lets the adding finish`, async () => {
      const items = [own(0), own(1)];
      const win = await standalone([paper(0), paper(1), paper(2)]);
      button(win, "add-cite-btn").click(); // outside a citation: add and close
      const ask = await question();
      expect(win.closed).toBe(false);
      DECLINE[how](ask);
      await until(() => win.closed);
      expect(items.map(i => i.names())).toEqual([[], []]);
      expect([saves, files.size, reviews().length]).toEqual([0, 0, 1]);
      expect(state.papers[2]._zoteroItemId).toBeTruthy(); // the new one was added
    });
  }

  it("one paper: silent writes with a journal, hybrid and preview ask", async () => {
    for (const mode of ["silent", "hybrid", "preview"]) {
      library.length = 0; windows = []; files.clear(); state.mode = mode;
      __resetPersistentDialogWindowForTests();
      const item = own(0);
      const win = await standalone([paper(0)]);
      button(win, "add-library-btn").click();
      // The journal is written once more after the item: not into the next round
      if (mode === "silent") { await until(() => item.names().length === 2); await tick(150); }
      else { DECLINE.Cancel(await question()); await tick(150); }
      expect(item.names()).toEqual(mode === "silent" ? NAMES : []);
      expect([reviews().length, files.size]).toEqual(mode === "silent" ? [0, 1] : [1, 0]);
    }
  });

  it("one paper, silent: a record found by its title only is asked about, not ticked", async () => {
    state.mode = "silent";
    const item = own(0, { DOI: "" });
    const win = await standalone([paper(0)]);
    button(win, "add-library-btn").click();
    await until(() => reviews()[0]?.document.querySelector(".doifix-badge-malformed"));
    expect(button(reviews()[0], "doifix-apply").disabled).toBe(true);
    expect(item.names()).toEqual([]);
  });

  it("one paper, silent: joined from records of different works, it is asked about, not written", async () => {
    state.mode = "silent";
    const item = own(0);
    const win = await standalone([{ ...paper(0), conflicting: true }]);
    button(win, "add-library-btn").click();
    await until(() => reviews()[0]?.document.querySelector(".doifix-badge-malformed"));
    expect(button(reviews()[0], "doifix-apply").disabled).toBe(true);
    expect(item.names()).toEqual([]);
  });

  it("a repeated click neither adds nor asks twice, and closing the search window ends the question", async () => {
    own(0); own(1);
    const win = await standalone([paper(0), paper(1)]);
    button(win, "add-library-btn").click();
    button(win, "add-library-btn").click();
    const ask = await question();
    expect(reviews()).toHaveLength(1);
    expect(win.document.body.inert).toBe(true);
    win.close();
    await until(() => ask.closed);
    expect(saves).toBe(0);
  });

  it("new papers are added with their authors and without a question", async () => {
    const win = await standalone([paper(0)]);
    button(win, "add-library-btn").click();
    await tick(150);
    expect(reviews()).toHaveLength(0);
    expect(state.papers[0]._zoteroItemId).toBeTruthy();
  });
});

describe("Citing papers already in the library without authors", () => {
  it("asks once before the citation is sent, which then holds every paper", async () => {
    const items = [own(0), own(1)];
    const { io, win } = await citation([paper(0), paper(1)]);
    button(win, "add-cite-btn").click();
    const ask = await question();
    expect(io.accept).not.toHaveBeenCalled();
    button(ask, "doifix-apply").click();
    await until(() => io.accept.mock.calls.length);
    expect(items.map(i => i.names())).toEqual([NAMES, NAMES]);
    expect(ids(io)).toEqual([1, 2]);
    expect(reviews()).toHaveLength(1);
  });

  for (const how of Object.keys(DECLINE)) {
    it(`${how} still cites every paper, unchanged`, async () => {
      own(0); own(1);
      const { io, win } = await citation([paper(0), paper(1)]);
      button(win, "add-cite-btn").click();
      DECLINE[how](await question());
      await until(() => io.accept.mock.calls.length);
      expect(ids(io)).toEqual([1, 2]);
      expect([saves, files.size, win.closed]).toEqual([0, 0, true]);
    });
  }

  it("a citation cancelled during the question sends and writes nothing", async () => {
    own(0); own(1);
    const { io, win } = await citation([paper(0), paper(1)]);
    button(win, "add-cite-btn").click();
    const ask = await question();
    win.close();
    await until(() => ask.closed);
    await tick(30);
    expect(io.accept).not.toHaveBeenCalled();
    expect(io.cancel).toHaveBeenCalledTimes(1);
    expect(saves).toBe(0);
  });

  it("the same when the window tells only later that it was closed", async () => {
    own(0); own(1);
    const { io, win } = await citation([paper(0), paper(1)]);
    button(win, "add-cite-btn").click();
    const ask = await question();
    const tell = win.dispatchEvent.bind(win), late: Event[] = [];
    win.dispatchEvent = (e: Event) => e.type === "unload" ? !!late.push(e) : tell(e);
    win.close();
    await until(() => ask.closed);
    await tick(30);
    expect(io.accept).not.toHaveBeenCalled();
    late.forEach(tell);
    expect(io.cancel).toHaveBeenCalledTimes(1);
    expect([saves, io.accept.mock.calls.length]).toEqual([0, 0]);
  });

  it("one paper, silent: written with a journal, then cited", async () => {
    state.mode = "silent";
    const item = own(0);
    const { io, win } = await citation([paper(0)]);
    button(win, "add-cite-btn").click();
    await until(() => io.accept.mock.calls.length);
    expect([item.names(), files.size, reviews().length, ids(io)]).toEqual([NAMES, 1, 0, [1]]);
  });
});

describe("authors are proposed only for the same paper", () => {
  const propose = async (fields: Record<string, string>, p: Record<string, any>) => {
    const item = own(0, fields);
    const fills: ItemPlan[] = [];
    await addToZotero(paper(0, p) as any, true, fills);
    expect([item.names(), saves]).toEqual([[], 0]);
    return fills.map(f => f.changes[0].certain);
  };
  it("same DOI and title: certain", async () => { expect(await propose({}, {})).toEqual([true]); });
  it("same DOI, title of something else: uncertain", async () => {
    expect(await propose({}, { title: "Soil bacteria in alpine lakes" })).toEqual([false]);
  });
  it("same DOI, another part of the work: nothing", async () => {
    expect(await propose({ title: TITLES[0] + ". Part 1" }, { title: TITLES[0] + ". Part 2" })).toEqual([]);
  });
  it("same DOI, years far apart: nothing", async () => { expect(await propose({}, { year: 2010 })).toEqual([]); });
  it("without a list nothing is written and nothing is lost", async () => {
    const item = own(0);
    expect(await addToZotero(paper(0) as any, true)).toBe(item);
    expect([item.names(), saves]).toEqual([[], 0]);
  });
});
