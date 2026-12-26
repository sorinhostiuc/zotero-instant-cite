import { beforeEach, describe, expect, it, vi } from "vitest";
import { lookupCrossRefDOI, lookupCrossRefDOIBatch, searchCrossRef } from "../src/modules/api/crossref";
import { searchEuropePMC } from "../src/modules/api/europepmc";
import { searchPubMed } from "../src/modules/api/pubmed";
import { searchOpenLibrary } from "../src/modules/api/open-library";
import { searchGoogleBooks } from "../src/modules/api/google-books";
import { searchDOAJ } from "../src/modules/api/doaj";
import { orchestrateSearch } from "../src/modules/search-orchestrator";
import { updateSelectedItems, updateSingleItem } from "../src/modules/item-updater";
import { findAndMergeUpdates, findMatch } from "../src/modules/auto-updater";
import { runAuthorRestoreWithUI, runFixerWithUI, scanCreators, scanMissingAuthors } from "../src/modules/creator-fixer";
import { runDoiFixerWithUI } from "../src/modules/doi-fixer-dialog";
import { scanLibraryForDoiIssues } from "../src/modules/doi-fixer";
import { openReview } from "../src/modules/review-dialog";
import { consentOrSay, SourceAccess } from "../src/modules/source-consent";
import { beginOperation } from "../src/modules/lifecycle";

const off = vi.hoisted(() => ({ list: [] as string[], set: vi.fn() }));

vi.mock("../src/modules/preferences", async load => ({
  ...(await load<object>()),
  getDisabledSources: () => off.list,
  setDisabledSources: off.set,
}));
vi.mock("../src/modules/api/crossref", async load => ({ ...(await load<object>()), searchCrossRef: vi.fn(), lookupCrossRefDOI: vi.fn(), lookupCrossRefDOIBatch: vi.fn() }));
vi.mock("../src/modules/api/europepmc", async load => ({ ...(await load<object>()), searchEuropePMC: vi.fn() }));
vi.mock("../src/modules/api/pubmed", () => ({ searchPubMed: vi.fn() }));
vi.mock("../src/modules/api/open-library", () => ({ searchOpenLibrary: vi.fn() }));
vi.mock("../src/modules/api/google-books", () => ({ searchGoogleBooks: vi.fn() }));
vi.mock("../src/modules/api/doaj", () => ({ searchDOAJ: vi.fn() }));
vi.mock("../src/modules/search-orchestrator", async load => ({ ...(await load<object>()), orchestrateSearch: vi.fn() }));
vi.mock("../src/modules/review-dialog", async load => ({ ...(await load<object>()), openReview: vi.fn() }));

const lookups = { lookupCrossRefDOI, lookupCrossRefDOIBatch, searchCrossRef, searchEuropePMC, searchPubMed, searchOpenLibrary, searchGoogleBooks, searchDOAJ };
const contacted = () => Object.entries(lookups).filter(([, f]) => vi.mocked(f).mock.calls.length).map(([n]) => n);

function item(fields: Record<string, string>, itemType = "journalArticle") {
  return {
    id: 1, itemType, itemTypeID: 1, libraryID: 1, deleted: false,
    getField: (f: string) => fields[f] ?? "",
    setField: vi.fn(), getCreators: () => [], getCreatorsJSON: () => [], saveTx: vi.fn(),
    isNote: () => false, isAttachment: () => false, isRegularItem: () => true,
    clone() { return { ...this }; },
  };
}
const article = () => item({ title: "A forensic study of something long enough", DOI: "10.1234/abc" });
const confirm = vi.fn();
const alert = vi.fn();
let selected: any[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  off.list = ["CrossRef", "PubMed", "EuropePMC", "OpenLibrary", "DOAJ"];
  selected = [article()];
  for (const f of Object.values(lookups)) vi.mocked(f).mockResolvedValue({ results: [] } as any);
  vi.mocked(lookupCrossRefDOIBatch).mockResolvedValue(new Map());
  vi.mocked(orchestrateSearch).mockResolvedValue({ papers: [] } as any);
  confirm.mockReturnValue(false);
  (globalThis as any).Zotero = {
    getMainWindow: () => ({ openDialog: vi.fn(() => { throw new Error("window opened"); }) }),
    getActiveZoteroPane: () => ({ getSelectedItems: () => selected }),
    ItemTypes: { getName: () => "journalArticle", getID: () => 1 },
    log: () => {}, Prefs: { get: () => undefined },
  };
  (globalThis as any).Services = {
    prompt: { confirm, alert, confirmEx: () => 0, BUTTON_POS_0: 1, BUTTON_POS_1: 256, BUTTON_POS_2: 65536, BUTTON_TITLE_IS_STRING: 127, BUTTON_TITLE_CANCEL: 1 },
    wm: { getMostRecentWindow: () => null },
  };
});

const paper = () => ({ id: "p", title: "A forensic study of something long enough", authors: [], doi: "10.1234/abc", isOpenAccess: false, sources: [] }) as any;

describe.each([
  ["AutoUpdate Item", () => updateSelectedItems()],
  ["AutoUpdate on a card", () => findAndMergeUpdates(paper())],
  ["Fix Creators", () => runFixerWithUI()],
  ["Restore Authors", () => runAuthorRestoreWithUI()],
  ["Fix DOIs", () => runDoiFixerWithUI()],
])("%s with its sources off", (name, run) => {
  it("asks once and, after a no, contacts nobody, says so and keeps the preferences", async () => {
    // Restore Authors has its own "Start?" question first
    if (name === "Restore Authors") confirm.mockReturnValueOnce(true);
    const out: any = await run();
    const questions = confirm.mock.calls.filter(c => String(c[1]).includes("switched off"));
    expect(questions).toHaveLength(1);
    expect(questions[0][2]).toContain("CrossRef, to ");
    expect(contacted()).toEqual([]);
    expect(orchestrateSearch).not.toHaveBeenCalled();
    expect(openReview).not.toHaveBeenCalled();
    const said = alert.mock.calls.map(c => c[2]).join() + (out?.refused ?? "");
    expect(said).toContain("CrossRef");
    expect(off.set).not.toHaveBeenCalled();
  });
});

describe("Restore Authors after a no, with other sources on", () => {
  it("goes on with them and names what it leaves out", async () => {
    off.list = ["CrossRef"];
    confirm.mockReturnValueOnce(true); // Start?
    await runAuthorRestoreWithUI();
    expect(openReview).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][2]).toBe("CrossRef is switched off and you did not allow it. The rest goes on with the sources that are on.");
  });
});

describe("tools after a yes", () => {
  it("asks one question for a whole selection", async () => {
    confirm.mockReturnValue(true);
    selected = [article(), article(), item({ title: "Book", ISBN: "9780306406157" }, "book")];
    (globalThis as any).Zotero.ItemTypes.getName = (id: number) => id === 2 ? "book" : "journalArticle";
    selected[2].itemTypeID = 2;
    await updateSelectedItems();
    // A selection is looked up by the preview, with the same permission
    await vi.mocked(openReview).mock.calls[0][0].scan(beginOperation(), () => {});
    expect(confirm).toHaveBeenCalledTimes(1);
    // Google Books has no switch of its own, so the question has to name it
    expect(confirm.mock.calls[0][2]).toContain("OpenLibrary, to look up books by ISBN (Google Books too)");
    expect(lookupCrossRefDOI).toHaveBeenCalledTimes(2);
    expect(searchOpenLibrary).toHaveBeenCalledTimes(1);
  });

  it("passes only selected or granted sources to the card search", async () => {
    confirm.mockReturnValue(true);
    off.list = ["CrossRef", "LoC"];
    await findAndMergeUpdates(paper());
    const sources = vi.mocked(orchestrateSearch).mock.calls[0][0].sources!;
    // PubMed can answer for a DOI, so nothing had to be asked
    expect(confirm).not.toHaveBeenCalled();
    expect(sources).toContain("PubMed");
    expect(sources).not.toContain("CrossRef");
    expect(sources).not.toContain("LoC");
  });
});

describe("scans leave switched-off sources alone", () => {
  const library = (...items: any[]) => {
    const z = (globalThis as any).Zotero;
    z.Libraries = { userLibraryID: 1 };
    z.Search = class { addCondition() {} async search() { return items.map((_, i) => i); } };
    z.Items = { get: (i: number) => items[i], getAll: async () => items, getAsync: async () => items };
  };

  it("library match and single update", async () => {
    await findMatch(article(), "journalArticle");
    await updateSingleItem(article(), undefined, new SourceAccess());
    expect(contacted()).toEqual([]);
  });

  it("creator scans", async () => {
    library(article(), item({ title: "Book", ISBN: "9780306406157" }, "book"));
    await scanCreators(true, beginOperation());
    await scanMissingAuthors(beginOperation());
    expect(contacted()).toEqual([]);
  });

  it("DOI scan refuses to run without CrossRef", async () => {
    library(article());
    await expect(scanLibraryForDoiIssues()).rejects.toThrow("CrossRef is switched off");
    expect(contacted()).toEqual([]);
  });
});

describe("AutoUpdate Library after a no, with other sources on", () => {
  it("goes on and opens its window", () => {
    const access = new SourceAccess(["CrossRef"], () => false);
    expect(consentOrSay(access, "AutoUpdate Library",
      [{ sources: ["CrossRef"], why: "verify DOIs" }], ["CrossRef", "EuropePMC"])).toBe(true);
    expect(access.allows("CrossRef")).toBe(false);
  });
});

describe("Fix DOIs with every source off", () => {
  it("says CrossRef is the only service it will contact", () => {
    runDoiFixerWithUI();
    expect(confirm.mock.calls[0][2]).toContain("CrossRef, to check every DOI; no other service is contacted");
  });
});
