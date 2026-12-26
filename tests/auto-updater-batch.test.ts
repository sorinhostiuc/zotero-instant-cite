import { beforeEach, describe, expect, it, vi } from "vitest";
const api = vi.hoisted(() => ({
  lookupCrossRefDOI: vi.fn(), searchCrossRef: vi.fn(), searchEuropePMC: vi.fn(), searchPubMed: vi.fn(),
  searchDOAJ: vi.fn(), searchOpenLibrary: vi.fn(), searchGoogleBooks: vi.fn(),
}));
vi.mock("../src/modules/api/crossref", () => api);
vi.mock("../src/modules/api/europepmc", () => api);
vi.mock("../src/modules/api/pubmed", () => api);
vi.mock("../src/modules/api/doaj", () => api);
vi.mock("../src/modules/api/open-library", () => api);
vi.mock("../src/modules/api/google-books", () => api);

import { batchAutoUpdateLibrary } from "../src/modules/auto-updater";
import { applyEntries } from "../src/modules/change-journal";
import { beginOperation } from "../src/modules/lifecycle";
import { chosenEntries, defaultTicks } from "../src/modules/review-dialog";
import { au, createItem, installFiles, installZotero, rec, resp } from "./meta-helpers";

const TITLE = "Outcomes of hip fracture surgery in older adults";
const DOI = "10.1000/hip.2020";
let library: any[];

beforeEach(() => {
  library = [];
  installZotero(library);
  installFiles(new Map());
  const Z = (globalThis as any).Zotero;
  Z.Prefs = { get: () => undefined, set: vi.fn(), clear: vi.fn() };
  Z.Items.getByLibraryAndKey = (_: number, key: string) => library.find(i => i.key === key) || false;
  Z.Search = class {
    type = "";
    addCondition(f: string, _o: string, v: string) { if (f === "itemType") this.type = v; }
    async search() { return library.filter(i => i.itemType === this.type).map(i => i.id); }
  };
  for (const fn of Object.values(api)) fn.mockReset().mockResolvedValue(resp());
});

function add(fields: Record<string, string>, type = "journalArticle", creators: any[] = [{ firstName: "Ana", lastName: "Ionescu" }]) {
  const item = createItem(type, { title: TITLE, ...fields }, creators, library.length + 1);
  Object.assign(item, { key: "K" + item.id, libraryID: 1, isNote: () => false, isAttachment: () => false });
  library.push(item);
  return item;
}
const article = (o: Record<string, any> = {}) => rec({ title: TITLE, authors: [au("Ionescu", "Ana")], year: 2020, doi: DOI, statedType: "journalArticle", ...o });

/** Scan, then apply what the preview ticks on its own (or everything it allows). */
async function run(all = false) {
  const results = await batchAutoUpdateLibrary();
  for (const item of library) expect(item.saveTx).not.toHaveBeenCalled();
  const plans = results.flatMap(r => r.plan ? [r.plan] : []);
  const ticks = new Set(all ? plans.flatMap(p => p.changes) : plans.flatMap(defaultTicks));
  await applyEntries("AutoUpdate", chosenEntries(plans, ticks), beginOperation());
  return { results, change: (field: string) => plans.flatMap(p => p.changes).find(c => c.field === field) };
}

describe("AutoUpdate Library", () => {
  it("fills and corrects from the record of the item's own DOI, after the preview", async () => {
    const item = add({ DOI, date: "2020", volume: "11" });
    api.lookupCrossRefDOI.mockResolvedValue(resp(article({ volume: "12", issue: "3", pages: "100-110" })));
    await run();
    expect(item.fields).toMatchObject({ volume: "12", issue: "3", pages: "100-110" });
  });

  it("does not move 2020-11-28 to the print year 2021", async () => {
    const item = add({ DOI, date: "2020-11-28" });
    api.lookupCrossRefDOI.mockResolvedValue(resp(article({ year: 2021, altYears: [2020], volume: "1", pages: "1-2" })));
    const { change } = await run(true);
    expect(change("date")).toBeUndefined();
    expect(item.fields.date).toBe("2020-11-28");
  });

  it("never edits a full date, not even when everything is ticked", async () => {
    const item = add({ DOI, date: "2020-03-04" });
    api.lookupCrossRefDOI.mockResolvedValue(resp(article({ year: 1995, volume: "1", pages: "1-2" })));
    const { change } = await run(true);
    expect(change("date")).toMatchObject({ applicable: false });
    expect(item.fields.date).toBe("2020-03-04");
  });

  it("a contradicted DOI and a title hit by another author change nothing on their own", async () => {
    const before = { DOI, date: "2020", volume: "11", pages: "5-9", publicationTitle: "Acta Orthopaedica" };
    const item = add(before);
    const other = article({ authors: [au("Zimmer", "Karl")], doi: "10.2000/other", volume: "40", pages: "300-310", journal: "Zeitschrift für Chirurgie" });
    api.lookupCrossRefDOI.mockResolvedValue(resp(rec({ title: "Zebrafish models of cardiac regeneration", authors: [au("Doe", "J")], year: 2001, doi: DOI })));
    api.searchCrossRef.mockResolvedValue(resp(other));
    await run();
    expect(item.fields).toMatchObject(before);
  });

  it("without an answer for the DOI, existing values cannot be replaced at all", async () => {
    const item = add({ DOI, date: "2020", volume: "11" });
    api.lookupCrossRefDOI.mockRejectedValue(new Error("HTTP 503"));
    api.searchCrossRef.mockResolvedValue(resp(article({ doi: "", volume: "40", issue: "2" })));
    const { change } = await run(true);
    expect(change("volume")).toMatchObject({ applicable: false });
    expect(item.fields.volume).toBe("11");
    expect(change("issue")?.certain).toBe(false);
  });

  it.each([["100-110", "100"], ["100-110", "250"], ["1234-41", "1234-1241"]])("pages %s stay when the record says %s", async (have, record) => {
    const item = add({ DOI, date: "2020", pages: have, volume: "1" });
    api.lookupCrossRefDOI.mockResolvedValue(resp(article({ pages: record, volume: "1" })));
    await run(true);
    expect(item.fields.pages).toBe(have);
  });

  it("the other ISBN form is the same book; another edition's is uncertain", async () => {
    const same = add({ ISBN: "9780306406157", date: "2020" }, "book");
    api.searchOpenLibrary.mockResolvedValue(resp(article({ doi: "", isbn: "0306406152" })));
    expect((await run()).change("ISBN")).toBeUndefined();
    expect(same.fields.ISBN).toBe("9780306406157");
  });

  it("stops at Cancel without a proposal for the item in progress, and keeps the checkpoint", async () => {
    add({ DOI, date: "2020" });
    const second = add({ DOI: DOI + "b", date: "2020" });
    const cancelToken = { cancelled: false };
    api.lookupCrossRefDOI.mockResolvedValueOnce(resp(article({ volume: "1", pages: "1-2" })))
      .mockImplementationOnce(async () => { cancelToken.cancelled = true; return resp(article({ volume: "2", pages: "3-4" })); });
    const results = await batchAutoUpdateLibrary({ cancelToken });
    expect(results).toHaveLength(1);
    expect(second.fields.volume).toBeUndefined();
    const { Prefs } = (globalThis as any).Zotero;
    expect(Prefs.set).toHaveBeenLastCalledWith("InstantCite.autoUpdateCheckpoint", 1);
    expect(Prefs.clear).not.toHaveBeenCalled();
  });

  it("resuming after an item was deleted does not skip another one", async () => {
    for (const n of [1, 2, 3, 4]) add({ DOI: `${DOI}.${n}`, date: "2020" });
    const order = [1, 2, 3, 4];
    library.splice(0, 1);
    const results = await batchAutoUpdateLibrary({ startFrom: 2, order });
    expect(results.map(r => r.itemId)).toEqual([3, 4]);
  });
});
