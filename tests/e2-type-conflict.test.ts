import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/modules/api/crossref", () => ({ lookupCrossRefDOI: vi.fn(), searchCrossRef: vi.fn() }));
vi.mock("../src/modules/api/europepmc", () => ({ searchEuropePMC: vi.fn() }));
vi.mock("../src/modules/api/pubmed", () => ({ searchPubMed: vi.fn() }));
vi.mock("../src/modules/search-orchestrator", async (orig) => ({ ...(await orig<any>()), orchestrateSearch: vi.fn() }));

import { lookupCrossRefDOI } from "../src/modules/api/crossref";
import { searchPubMed } from "../src/modules/api/pubmed";
import { applyAutoUpdates, findAndMergeUpdates } from "../src/modules/auto-updater";
import { updateSingleItem } from "../src/modules/item-updater";
import { orchestrateSearch } from "../src/modules/search-orchestrator";
import { planUpdate } from "../src/modules/update-plan";
import { factsOf } from "../src/modules/utils/match";

const TITLE = "A robust study of synthetic overwriting behaviour";
const OWN = { title: TITLE, publicationTitle: "Lancet Oncology", DOI: "10.7777/ow123", date: "2019", volume: "4" };

function createItem(itemType: string, fields: Record<string, string> = OWN) {
  const saved: Record<string, string> = { ...fields };
  const item: any = {
    id: 1, libraryID: 1, itemType, itemTypeID: itemType,
    getField: (f: string) => saved[f] ?? "",
    setField: (f: string, v: string) => { saved[f] = v; },
    getCreators: () => [{ firstName: "Dan", lastName: "Ionescu", creatorType: "author" }],
    setCreator: () => {},
    setType: vi.fn((t: string) => { item.itemType = item.itemTypeID = t; }),
    saveTx: vi.fn(async () => undefined),
    saved,
  };
  return item;
}

const record = (itemType: string, more: Record<string, unknown> = {}) => ({
  id: "crossref:x", title: TITLE, authors: [{ name: "Dan Ionescu", lastName: "Ionescu", firstName: "Dan" }],
  year: 2019, doi: "10.7777/ow123", journal: "Pub House", publisher: "Pub House", volume: "99", pages: "5-9",
  itemType, isOpenAccess: false, sources: ["CrossRef"], ...more,
});
const found = (paper: any) => ({ source: "CrossRef", totalCount: 1, searchTimeMs: 0, results: [paper] }) as any;

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as any).Zotero = {
    ItemTypes: { getName: (id: string) => id, getID: (name: string) => name },
    Libraries: { userLibraryID: 1 }, log: () => {}, Prefs: { get: () => false },
  };
});

describe("AutoUpdate Item keeps the type and venue of the item", () => {
  for (const type of ["book", "bookSection", "conferencePaper", "preprint", "report", "thesis"]) {
    it(`journalArticle, ${type} record: nothing converted or overwritten`, async () => {
      vi.mocked(lookupCrossRefDOI).mockResolvedValue(found(record(type, { year: 2026 })));
      const item = createItem("journalArticle", { ...OWN, pages: "" });
      const lines = await updateSingleItem(item);
      expect(item.setType).not.toHaveBeenCalled();
      expect(item.saved).toEqual({ ...OWN, pages: "" });
      expect(lines.join("\n")).toContain(`record type is ${type}, item left as journalArticle`);
      expect(lines.join("\n")).toContain("Pub House");
    });
  }

  it("a book chapter PMID does not move a journalArticle to the book's year", async () => {
    vi.mocked(searchPubMed).mockResolvedValue(found(record("bookSection", { year: 2026, doi: undefined })));
    const item = createItem("journalArticle", { title: TITLE, date: "2020", extra: "PMID: 28613577" });
    await updateSingleItem(item);
    expect(item.saved.date).toBe("2020");
    expect(item.setType).not.toHaveBeenCalled();
  });

  it("a book item is not turned into a journalArticle", async () => {
    vi.mocked(lookupCrossRefDOI).mockResolvedValue(found(record("journalArticle")));
    const item = createItem("book", { title: TITLE, DOI: "10.7777/ow123", publisher: "Penguin", date: "2019" });
    await updateSingleItem(item);
    expect(item.setType).not.toHaveBeenCalled();
    expect(item.saved.publisher).toBe("Penguin");
  });

  it("a webpage, which says nothing about the kind of work, is still converted", async () => {
    vi.mocked(lookupCrossRefDOI).mockResolvedValue(found(record("journalArticle")));
    const item = createItem("webpage", { title: TITLE, DOI: "10.7777/ow123" });
    await updateSingleItem(item);
    expect(item.itemType).toBe("journalArticle");
    expect(item.saved.volume).toBe("99");
  });
});

describe("AutoUpdate Library marks values from a record of another type", () => {
  it("uncertain, with the type warning, for every venue field and the year", () => {
    const paper = record("conferencePaper", { year: 2021 });
    const plan = planUpdate(createItem("journalArticle"), "journalArticle",
      { paper: paper as any, source: "CrossRef", matchedBy: "doi", certain: true }, true)!;
    expect(plan.changes.map(c => c.field).sort()).toEqual(["date", "pages", "publicationTitle", "volume"]);
    for (const c of plan.changes) {
      expect(c.certain).toBe(false);
      expect(c.reason).toContain("record type is conferencePaper");
    }
  });

  it("stays certain when the types agree", () => {
    const plan = planUpdate(createItem("journalArticle"), "journalArticle",
      { paper: record("journalArticle") as any, source: "CrossRef", matchedBy: "doi", certain: true }, true)!;
    expect(plan.changes.every(c => c.certain)).toBe(true);
  });
});

describe("AutoUpdate from the dialog", () => {
  it("silent mode writes no venue value, not even into an empty field", async () => {
    vi.mocked(orchestrateSearch).mockResolvedValue({ papers: [record("book", { place: "FL" })] } as any);
    const item = createItem("journalArticle", { ...OWN, volume: "" });
    const card = { title: TITLE, authors: [{ name: "Dan Ionescu" }], year: 2019, doi: "10.7777/ow123",
      journal: "Lancet Oncology", itemType: "journalArticle", sources: ["Zotero"] } as any;
    const result = await findAndMergeUpdates(card, factsOf(item));
    const bound = result.diffs.filter(d => ["journal", "volume", "pages", "publisher", "place"].includes(d.field));
    expect(bound.length).toBeGreaterThan(2);
    for (const d of bound) {
      expect(d.uncertain).toBe(true);
      expect(d.warning).toContain("record type is book");
    }
    applyAutoUpdates(item, result, "silent");
    expect(item.saved).toMatchObject({ publicationTitle: "Lancet Oncology", volume: "" });
    expect(item.saved.publisher).toBeUndefined();
  });
});
