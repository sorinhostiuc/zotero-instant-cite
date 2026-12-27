import { readFileSync } from "fs";
import { join } from "path";
import { JSDOM } from "jsdom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const prefs = vi.hoisted(() => ({ disabled: [] as string[] }));

vi.mock("../src/modules/dialog-window-manager", () => ({
  getPersistentDialogWindow: vi.fn(),
  clearPersistentDialogWindow: vi.fn(),
  openFreshDialogWindow: vi.fn(),
  openOrReuseDialogWindow: vi.fn((main: any, init: (w: any) => void) => { init(main.dialog); return main.dialog; }),
  sendDialogToBackground: vi.fn(),
}));
vi.mock("../src/modules/result-renderer", () => ({
  renderResults: vi.fn(),
  clearResults: vi.fn(),
  updateSourceTabs: vi.fn(),
  showLoading: vi.fn(),
  hideLoading: vi.fn(),
}));
vi.mock("../src/modules/search-orchestrator", () => ({ orchestrateSearch: vi.fn() }));
vi.mock("../src/modules/api/zotero-local", () => ({ searchZoteroLocal: vi.fn() }));
vi.mock("../src/modules/zotero-bridge", () => ({ addToZotero: vi.fn(), downloadAndOpenPDF: vi.fn(), openPaperOrPDF: vi.fn() }));
vi.mock("../src/modules/settings-dialog", () => ({ openSettingsDialog: vi.fn() }));
vi.mock("../src/modules/preferences", () => ({
  getDisabledSources: vi.fn(() => prefs.disabled),
  setDisabledSources: vi.fn(),
  getDefaultSort: vi.fn(() => "relevance"),
  getDefaultSortDir: vi.fn(() => "desc"),
  isLocalSearchEnabled: vi.fn(() => false),
  getMaxResults: vi.fn(() => 100),
  getAutoUpdateMode: vi.fn(() => "silent"),
  getSearchDialogWindowSize: vi.fn(() => ({ width: 1050, height: 800 })),
}));
vi.mock("../src/modules/auto-updater", () => ({ findAndMergeUpdates: vi.fn(), applyAutoUpdates: vi.fn(), showPreviewModal: vi.fn() }));
vi.mock("../src/modules/dedup-dialog", () => ({ openMergeDialog: vi.fn() }));
vi.mock("../src/modules/integration-patch", () => ({ getDocumentItemIds: vi.fn(() => new Set()), loadDocumentItemIdsFromCitationIO: vi.fn() }));

import { openSearchDialog } from "../src/modules/search-dialog";
import { orchestrateSearch } from "../src/modules/search-orchestrator";
import { renderResults } from "../src/modules/result-renderer";
import { setDisabledSources } from "../src/modules/preferences";

const xhtml = readFileSync(join(__dirname, "../addon/chrome/content/instantcite.xhtml"), "utf-8");
const paper = (year: number) => ({ id: "p" + year, title: "T" + year, authors: [], year, isOpenAccess: false, sources: ["PubMed"] });

function openDialog() {
  const { window } = new JSDOM(xhtml, { contentType: "application/xhtml+xml" });
  (globalThis as any).Zotero = { getMainWindow: () => ({ dialog: window }), log: () => {}, Integration: {} };
  openSearchDialog();
  return window.document;
}

const input = (doc: Document, id: string) => doc.getElementById(id) as HTMLInputElement;
const counter = (doc: Document) => doc.getElementById("results-count")!.textContent;

async function search(doc: Document, query = "forensic") {
  input(doc, "search-input").value = query;
  doc.getElementById("search-btn")!.click();
  await new Promise(r => setTimeout(r, 0));
  return vi.mocked(orchestrateSearch).mock.calls.at(-1)?.[0] as any;
}

const shown = () => (vi.mocked(renderResults).mock.calls.at(-1)![1] as any[]).map(p => p.year);

function answer(years: number[], extra: Record<string, unknown> = {}) {
  vi.mocked(orchestrateSearch).mockResolvedValue({
    papers: years.map(paper), totalCount: years.length, sourceCounts: { PubMed: years.length },
    searchTimeMs: 100, errors: [], ...extra,
  } as any);
}

beforeEach(() => {
  vi.clearAllMocks();
  prefs.disabled = [];
  answer([2010, 2022]);
});

describe("dialog year filter", () => {
  it("passes an upper limit on its own to the sources and filters by it", async () => {
    const doc = openDialog();
    input(doc, "year-to").value = "2015";
    const options = await search(doc);
    expect(options.yearTo).toBe(2015);
    expect(options.yearFrom).toBeUndefined();
    expect(shown()).toEqual([2010]);
  });

  it("passes a lower limit on its own", async () => {
    const doc = openDialog();
    input(doc, "year-from").value = "2015";
    const options = await search(doc);
    expect(options).toMatchObject({ yearFrom: 2015 });
    expect(options.yearTo).toBeUndefined();
    expect(shown()).toEqual([2022]);
  });

  it("ignores an upper limit still being typed", async () => {
    const doc = openDialog();
    input(doc, "year-to").value = "20";
    expect((await search(doc)).yearTo).toBeUndefined();
    expect(shown()).toEqual([2010, 2022]);
  });

  it("passes both limits", async () => {
    const doc = openDialog();
    input(doc, "year-from").value = "2005";
    input(doc, "year-to").value = "2015";
    expect(await search(doc)).toMatchObject({ yearFrom: 2005, yearTo: 2015 });
  });
});

describe("dialog result counter", () => {
  it.each([
    ["a source error", { errors: [{ source: "CrossRef", error: "HTTP 503" }] }],
    ["local results", { localSufficient: true }],
  ])("counts only what the year filter leaves, with %s", async (_name, extra) => {
    answer([2010, 2022], extra);
    const doc = openDialog();
    input(doc, "year-from").value = "2015";
    await search(doc);
    expect(shown()).toEqual([2022]);
    expect(counter(doc)).toMatch(/(^|\u2014 )1 /);
  });
});

describe("advanced year against the year bar", () => {
  it("replaces the bar for the sources and for the list alike", async () => {
    const doc = openDialog();
    input(doc, "year-from").value = "2015";
    input(doc, "adv-year").value = "2005-2012";
    expect(await search(doc)).toMatchObject({ yearFrom: 2005, yearTo: 2012 });
    expect(shown()).toEqual([2010]);
  });
});

describe("how a lookup ended", () => {
  const lookup = (failed: unknown[]) => ({ kind: "DOI", asked: ["CrossRef", "PubMed"], failed });

  it("shows an invalid identifier instead of a result count", async () => {
    answer([], { invalid: "DOI" });
    const doc = openDialog();
    await search(doc, "doi:banana");
    expect(counter(doc)).toBe("Not a valid DOI, nothing was searched");
  });

  it("tells a missing reference from an unavailable service", async () => {
    answer([], { lookup: lookup([]) });
    const doc = openDialog();
    await search(doc, "10.1234/abc");
    expect(counter(doc)).toMatch(/^DOI not found in CrossRef or PubMed — 0 results/);

    answer([], { lookup: lookup([{ source: "CrossRef", error: "HTTP 503: x" }]), errors: [{ source: "CrossRef", error: "HTTP 503: x" }] });
    await search(doc, "10.1234/abc");
    expect(counter(doc)).toMatch(/^DOI could not be checked, service unavailable \(CrossRef: server error 503\) — 0 results/);
  });

  it("does not call a DOI missing when the text fallback ran because of a failure", async () => {
    answer([2022], { doiFallback: true, lookup: lookup([{ source: "CrossRef", error: "Request timeout" }]) });
    const doc = openDialog();
    await search(doc, "10.1234/abc");
    expect(counter(doc)).toMatch(/^DOI could not be checked.*CrossRef: timed out.*showing 1 text-search results/);
  });

  it("names a rate limited source next to the results of the others", async () => {
    answer([2022], { errors: [{ source: "OpenAlex", error: "HTTP 429: Too Many Requests" }] });
    const doc = openDialog();
    await search(doc);
    expect(counter(doc)).toBe("Incomplete search (OpenAlex: rate limited) \u2014 1 result in 0.1s");
  });
});

describe("a refusal message", () => {
  it.each(["search-input", "adv-title"])("is cleared when %s is edited", async (field) => {
    answer([], { refused: "PubMed" });
    const doc = openDialog();
    await search(doc, "PMID: 12345678");
    expect(counter(doc)).toContain("PubMed");

    input(doc, field).value = "other";
    input(doc, field).dispatchEvent(new (doc.defaultView as any).Event("input"));
    expect(counter(doc)).toBe("");
  });
});

describe("results of a source allowed for one search", () => {
  it("are shown, without ticking the box or saving the choice", async () => {
    prefs.disabled = ["PubMed"];
    answer([2022], { consented: ["PubMed"] });
    const doc = openDialog();
    await search(doc, "12345678");
    expect(shown()).toEqual([2022]);
    expect(counter(doc)).not.toMatch(/filtered/);
    expect(input(doc, "src-pubmed").checked).toBe(false);
    expect(setDisabledSources).not.toHaveBeenCalled();
  });
});

describe("the consent question of a search", () => {
  it("is put over the dialog and dropped once the query is replaced", async () => {
    const confirm = vi.fn(() => true);
    (globalThis as any).Services = { prompt: { confirm } };
    const doc = openDialog();
    await search(doc, "12345678");
    const [, , ask, cancelled] = vi.mocked(orchestrateSearch).mock.calls.at(-1)! as any[];
    ask("Op", [{ source: "PubMed", why: "look up the PMID" }]);
    expect((confirm.mock.calls[0] as any[])[0]).toBe(doc.defaultView);
    expect(cancelled()).toBe(false);
    input(doc, "search-input").value = "something else";
    expect(cancelled()).toBe(true);
    delete (globalThis as any).Services;
  });
});

describe("a source waiting out a rate limit", () => {
  it("is named in the status line", async () => {
    const doc = openDialog();
    vi.mocked(orchestrateSearch).mockImplementationOnce((async (_o: unknown, progress: any) => {
      progress({ papers: [], pending: ["PubMed"], notice: "PubMed is rate limited, trying once more in 3 s" });
      return new Promise(() => {});
    }) as any);
    await search(doc, "forensic medicine");
    expect(counter(doc)).toBe("PubMed is rate limited, trying once more in 3 s");
  });
});

describe("source checkboxes", () => {
  it("sends none, not all, when every source is unchecked", async () => {
    prefs.disabled = ["Zotero", "PubMed", "EuropePMC", "CrossRef", "OpenAlex", "DOAJ", "OpenLibrary", "LoC", "BCUB", "ECHR", "EUR-Lex", "RO-Lex", "CourtListener"];
    const doc = openDialog();
    expect((await search(doc)).sources).toEqual([]);
  });
});
