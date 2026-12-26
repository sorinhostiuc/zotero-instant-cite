/** The item menu: one paper may be written without a preview, several never are. */
import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ lookup: vi.fn(), review: vi.fn(), mode: vi.fn() }));
vi.mock("../src/modules/api/crossref", () => ({
  lookupCrossRefDOI: m.lookup, searchCrossRef: vi.fn(async () => ({ results: [] })),
}));
vi.mock("../src/modules/api/europepmc", () => ({ searchEuropePMC: vi.fn(async () => ({ results: [] })) }));
vi.mock("../src/modules/review-dialog", async (orig) => ({ ...(await orig<any>()), openReview: m.review }));
vi.mock("../src/modules/preferences", async (orig) => ({ ...(await orig<any>()), getAutoUpdateMode: m.mode }));

import { applyEntries, loadJournal, planRestore } from "../src/modules/change-journal";
import { filledFields } from "../src/modules/dedup-dialog";
import { updateSelectedItems } from "../src/modules/item-updater";
import { beginOperation } from "../src/modules/lifecycle";
import { chosenEntries, defaultTicks } from "../src/modules/review-dialog";
import { PREF_DEFS } from "../src/modules/preferences";
import { au, createItem, installFiles, installZotero, rec } from "./meta-helpers";

const TITLE = "Outcomes of hip fracture surgery in older adults";
const files = new Map<string, string>();
let library: any[];
let alerts: string[];

function make(fields: Record<string, string>, creators: any[], id: number, libraryID = 1): any {
  const item = createItem("journalArticle", fields, creators, id);
  return Object.assign(item, {
    key: "K" + id, libraryID, isNote: () => false, isAttachment: () => false,
    getUsedFields: () => Object.keys(item.fields).filter(f => item.fields[f]),
    clone: () => make({ ...item.fields }, item.getCreators(), 900, libraryID),
  });
}
function add(n: number, libraryID = 1) {
  const item = make({ title: TITLE, DOI: "10.1000/abc.2020.00" + n, date: "2020", volume: "5", ISSN: n === 3 ? "1111-1111" : "" },
    [{ firstName: "Ana", lastName: "Ionescu", creatorType: "author" }], library.length + 1, libraryID);
  library.push(item);
  return item;
}
const volumes = () => library.map(i => i.fields.volume);
const select = (...items: any[]) => {
  (globalThis as any).Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => items });
};
const scan = async () => (await m.review.mock.calls[0][0].scan(beginOperation(), () => undefined));

beforeEach(() => {
  library = []; alerts = [];
  files.clear();
  installZotero(library);
  installFiles(files);
  const Z = (globalThis as any).Zotero;
  Z.Items.getByLibraryAndKey = (_: number, key: string) => library.find(i => i.key === key) || false;
  Z.getMainWindow = () => ({});
  (globalThis as any).Services = { prompt: { alert: (_w: any, _t: string, msg: string) => alerts.push(msg) } };
  m.review.mockReset();
  m.lookup.mockImplementation(async (doi: string) => ({
    results: [rec({ title: TITLE, statedType: "journalArticle", authors: [au("Ionescu", "Ana")], year: 2020, doi, volume: "7", issue: "2", ...(doi.endsWith("3") ? { issn: "2222-2222" } : {}) })],
  }));
});

describe("AutoUpdate from the item menu", () => {
  for (const mode of ["silent", "hybrid", "preview"]) {
    it(`two papers, ${mode}: only a preview is opened, nothing is written`, async () => {
      m.mode.mockReturnValue(mode);
      const items = [add(1), add(2)];
      select(...items);
      await updateSelectedItems();
      expect(m.review).toHaveBeenCalledTimes(1);
      const { plans } = await scan();
      expect(plans.map((p: any) => p.changes.map((c: any) => [c.field, c.old, c.new]))).toEqual(
        [1, 2].map(() => [["volume", "5", "7"], ["issue", "", "2"]]));
      expect(volumes()).toEqual(["5", "5"]);
      for (const i of items) expect(i.saveTx).not.toHaveBeenCalled();
      expect([...files.keys()]).toEqual([]);

      // Only what is ticked is written
      const ticked = new Set<any>([plans[1].changes[0]]);
      await applyEntries("AutoUpdate Items", chosenEntries(plans, ticked), beginOperation());
      expect(volumes()).toEqual(["5", "7"]);
      expect(items[1].fields.issue ?? "").toBe("");
      expect(items[0].saveTx).not.toHaveBeenCalled();
    });
  }

  it("one paper, silent: written at once, with a journal that brings the values back", async () => {
    m.mode.mockReturnValue("silent");
    const item = add(1);
    select(item);
    await updateSelectedItems();
    expect(m.review).not.toHaveBeenCalled();
    expect(item.fields).toMatchObject({ volume: "7", issue: "2" });
    const path = alerts[0].match(/Original values: (.*\.json)/)![1];
    const plans = planRestore(await loadJournal(path));
    await applyEntries("Restore", chosenEntries(plans, new Set(plans.flatMap(defaultTicks))), beginOperation());
    expect(item.fields).toMatchObject({ volume: "5", issue: "" });
  });

  it("one paper, silent: nothing is written when the journal cannot be", async () => {
    m.mode.mockReturnValue("silent");
    const item = add(1);
    select(item);
    (globalThis as any).Zotero.File.putContentsAsync = async () => { throw new Error("disk full"); };
    await updateSelectedItems();
    expect(item.saveTx).not.toHaveBeenCalled();
    expect(alerts[0]).toContain("Nothing was changed");
  });

  it("one paper, silent: an uncertain change is held back and named", async () => {
    m.mode.mockReturnValue("silent");
    const item = add(3);
    select(item);
    await updateSelectedItems();
    expect(item.fields).toMatchObject({ volume: "7", issue: "2", ISSN: "1111-1111" });
    expect(alerts[0]).toContain('volume: "5" → "7"');
    expect(alerts[0]).toMatch(/ISSN held back, uncertain: "1111-1111" → "2222-2222"/);
    expect(alerts[0]).not.toContain("± ISSN");
    const { entries } = await loadJournal(alerts[0].match(/Original values: (.*\.json)/)![1]);
    expect(entries[0].changes.map(c => c.field)).toEqual(["volume", "issue"]);
  });

  it("one paper, silent: with nothing certain there is no save and no journal", async () => {
    m.mode.mockReturnValue("silent");
    const item = add(3);
    Object.assign(item.fields, { volume: "7", issue: "2" });
    select(item);
    await updateSelectedItems();
    expect(item.saveTx).not.toHaveBeenCalled();
    expect(item.fields.ISSN).toBe("1111-1111");
    expect([...files.keys()]).toEqual([]);
    expect(alerts[0]).toMatch(/^Nothing was changed/);
    expect(alerts[0]).toContain("ISSN held back, uncertain");
  });

  it("one paper, silent: changes that go together wait for the uncertain one", async () => {
    m.mode.mockReturnValue("silent");
    const item = add(3);
    // The type change ties all fields of the item together
    m.lookup.mockResolvedValue({ results: [rec({ title: TITLE, authors: [au("Ionescu", "Ana")], year: 2020,
      doi: item.fields.DOI, volume: "7", issn: "2222-2222", itemType: "journalArticle" })] });
    item.setType("magazineArticle");
    (globalThis as any).Zotero.ItemFields.isValidForType = () => true;
    select(item);
    await updateSelectedItems();
    expect(item.itemType).toBe("magazineArticle");
    expect(item.saveTx).not.toHaveBeenCalled();
    expect([...files.keys()]).toEqual([]);
    for (const f of ["itemType", "volume", "ISSN"]) expect(alerts[0]).toContain(f + " held back");
  });

  for (const mode of ["hybrid", "preview"]) {
    it(`one paper, ${mode}: asks first, and writes only what is ticked`, async () => {
      m.mode.mockReturnValue(mode);
      const item = add(1);
      select(item);
      await updateSelectedItems();
      expect(item.saveTx).not.toHaveBeenCalled();
      expect([...files.keys()]).toEqual([]);
      expect(alerts).toEqual([]);
      expect(m.review).toHaveBeenCalledTimes(1);
      const { plans } = await scan();
      await applyEntries("AutoUpdate Items", chosenEntries(plans, new Set([plans[0].changes[1]])), beginOperation());
      expect(item.fields).toMatchObject({ volume: "5", issue: "2" });
    });
  }

  it("a note next to one paper does not make a batch", async () => {
    m.mode.mockReturnValue("silent");
    const item = add(1);
    select({ isNote: () => true, isAttachment: () => false }, item);
    await updateSelectedItems();
    expect(item.fields.volume).toBe("7");
  });

  it("another ISSN is shown and not ticked", async () => {
    m.mode.mockReturnValue("silent");
    select(add(3), add(1));
    await updateSelectedItems();
    const { plans } = await scan();
    expect(plans[0].changes.find((c: any) => c.field === "ISSN").certain).toBe(false);
    expect(defaultTicks(plans[0]).map(c => c.field)).toEqual(["volume", "issue"]);
  });

  it("a paper picked in a group library is still updated and restored", async () => {
    m.mode.mockReturnValue("silent");
    const item = add(1, 7);
    select(item);
    await updateSelectedItems();
    expect(item.fields.volume).toBe("7");
    const plans = planRestore(await loadJournal(alerts[0].match(/Original values: (.*\.json)/)![1]));
    expect(plans[0].changes.every(c => c.applicable !== false)).toBe(true);
  });

  it("the setting says that silent is for one paper", () => {
    const options = (PREF_DEFS as any[]).find(s => s.name === "autoUpdateMode").options;
    expect(options.map((o: any) => o.value)).toEqual(["hybrid", "preview", "silent"]);
    expect(options[2].label).toMatch(/one paper only/);
  });
});

it("merge shows what the master gets, without touching it", () => {
  const master = add(1), other = add(2);
  other.fields.issue = "4";
  master.fields.extra = "mine"; other.fields.extra = "PMID: 9";
  expect(filledFields(master, [other]).sort()).toEqual(["extra: PMID: 9", "issue: 4"]);
  expect(master.fields.issue ?? "").toBe("");
});
