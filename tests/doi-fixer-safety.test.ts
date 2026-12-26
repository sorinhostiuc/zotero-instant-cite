import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ batch: vi.fn(), search: vi.fn(), epmc: vi.fn(), one: vi.fn(), add: vi.fn() }));
vi.mock("../src/modules/api/crossref", () => ({
  DOI_BATCH_SIZE: 50, lookupCrossRefDOI: m.one, lookupCrossRefDOIBatch: m.batch, searchCrossRef: m.search,
}));
vi.mock("../src/modules/api/europepmc", () => ({ searchEuropePMC: m.epmc }));
vi.mock("../src/modules/zotero-bridge", () => ({ addToZotero: m.add }));

import { applyDoiFindings, scanLibraryForDoiIssues, type DoiFinding } from "../src/modules/doi-fixer";
import { loadJournal, planRestore } from "../src/modules/change-journal";
import { beginOperation } from "../src/modules/lifecycle";
import { au, createItem, installFiles, installZotero, rec, resp } from "./meta-helpers";

const TITLE = "Outcomes of hip fracture surgery in older adults";
const OTHER = "Deep learning for galaxy classification in wide surveys";
const files = new Map<string, string>();
let library: any[];
let log: string[];

function add(fields: Record<string, string>, creators: any[] = [{ firstName: "Ana", lastName: "Ionescu" }]) {
  const id = library.length + 1;
  const item = createItem("journalArticle", { title: TITLE, date: "2020", ...fields }, creators, id);
  const tags = new Set<string>();
  Object.assign(item, {
    key: "K" + id, libraryID: 1, isRegularItem: () => true, isNote: () => false, isAttachment: () => false,
    getTags: () => [...tags].map(tag => ({ tag })), addTag: (t: string) => tags.add(t), removeTag: (t: string) => tags.delete(t),
    getCollections: () => [],
  });
  item.saveTx = vi.fn(async () => { log.push("save" + id); });
  library.push(item);
  return item;
}
const wrong = (doi: string) => rec({ title: OTHER, authors: [au("Smith", "John")], year: 2019, doi });
const right = (o: Record<string, any> = {}) => rec({ title: TITLE, authors: [au("Ionescu", "Ana")], year: 2020, doi: "10.1000/right", ...o });

/** A finding as the scan makes it, for an item that carries another article's DOI. */
const scan = () => scanLibraryForDoiIssues() as Promise<DoiFinding[]>;

beforeEach(() => {
  library = []; log = []; files.clear();
  installZotero(library);
  installFiles(files, log);
  const Z = (globalThis as any).Zotero;
  Z.Items.getByLibraryAndKey = (_: number, key: string) => library.find(i => i.key === key) || false;
  Z.Items.getAll = async () => library;
  Z.Search = class {
    doi = "";
    addCondition(f: string, o: string, v: string) { if (f === "DOI" && o === "is") this.doi = v; }
    async search() { return library.filter(i => !this.doi || i.fields.DOI === this.doi).map(i => i.id); }
  };
  for (const f of Object.values(m)) f.mockReset();
  m.batch.mockImplementation(async (dois: string[]) => new Map(dois.map(d => [d.toLowerCase(), wrong(d)])));
  m.one.mockImplementation(async (d: string) => resp(wrong(d)));
  m.epmc.mockResolvedValue(resp());
  m.search.mockResolvedValue(resp());
  m.add.mockImplementation(async () => { log.push("add"); return { key: "NEW", addToCollection() {}, saveTx: async () => undefined }; });
});

describe("Fix DOIs, what is proposed", () => {
  it("is certain only when author, title, year and journal prove the right article", async () => {
    add({ DOI: "10.1000/wrong", publicationTitle: "Injury" });
    m.search.mockResolvedValue(resp(right({ journal: "Injury" })));
    expect((await scan())[0]).toMatchObject({ certain: true, plan: { kind: "repair", newDoi: "10.1000/right" } });
    m.search.mockResolvedValue(resp(right()));
    for (const f of await scan()) expect(f.certain).toBeFalsy();
    m.search.mockResolvedValue(resp(right({ journal: "Injury", year: 2005 })));
    for (const f of await scan()) expect(f.certain).toBeFalsy();
  });

  it("does not offer to clear a DOI when the search did not answer", async () => {
    add({ DOI: "10.1000/wrong" });
    m.search.mockRejectedValue(new Error("network error"));
    m.epmc.mockRejectedValue(new Error("network error"));
    const [f] = await scan();
    expect(f).toMatchObject({ plan: null, certain: false });
    expect(f.note).toContain("no answer");
  });

  it("offers clearing as uncertain when the search answered and found nothing", async () => {
    add({ DOI: "10.1000/wrong" });
    expect((await scan())[0]).toMatchObject({ certain: false, plan: { kind: "orphan", clearDoi: true } });
  });
});

describe("Fix DOIs, applying", () => {
  beforeEach(() => m.search.mockResolvedValue(resp(right())));

  it("writes the journal before the first save and can go back", async () => {
    const item = add({ DOI: "10.1000/wrong", extra: "PMID: 5" });
    const { outcomes, journal } = await applyDoiFindings(await scan(), beginOperation());
    expect(log.slice(0, 2)).toEqual(["journal", "save1"]);
    expect(outcomes[0].skipped).toBeUndefined();
    expect(item.fields.DOI).toBe("10.1000/right");
    const back = planRestore(await loadJournal(journal.path))[0].changes;
    expect(back.map(c => [c.field, c.new])).toEqual(expect.arrayContaining([["DOI", "10.1000/wrong"], ["extra", "PMID: 5"]]));
    expect(journal.data.createdItems).toEqual([{ key: "NEW", title: OTHER }]);
  });

  it.each([[2, undefined], [99, "disk full"]])("reports a journal that is incomplete at the end (failing up to write %i)", async (last, error) => {
    add({ DOI: "10.1000/wrong" });
    const findings = await scan();
    const file = (globalThis as any).Zotero.File, write = file.putContentsAsync;
    let n = 0;
    file.putContentsAsync = async (p: string, s: string) => {
      if (++n > 1 && n <= last) throw new Error("disk full");
      return write(p, s);
    };
    const { outcomes, journalError } = await applyDoiFindings(findings, beginOperation());
    expect(outcomes[0]).toMatchObject({ createdTitle: OTHER });
    expect(outcomes[0].error).toBeUndefined();
    expect(journalError).toBe(error);
  });

  it("leaves an item edited after the preview, and adds nothing for it", async () => {
    const item = add({ DOI: "10.1000/wrong" });
    const findings = await scan();
    item.fields.DOI = "10.1000/mine";
    const { outcomes } = await applyDoiFindings(findings, beginOperation());
    expect(outcomes[0].skipped).toContain("10.1000/mine");
    expect(item.fields.DOI).toBe("10.1000/mine");
    expect(item.fields.extra ?? "").toBe("");
    expect(item.saveTx).not.toHaveBeenCalled();
    expect(m.add).not.toHaveBeenCalled();
  });

  it("saves nothing more after Cancel, not even the recovered reference", async () => {
    const a = add({ DOI: "10.1000/wrong" });
    const b = add({ DOI: "10.1000/wrong2" });
    const findings = await scan();
    const op = beginOperation();
    a.saveTx = vi.fn(async () => { op.cancelled = true; });
    const { outcomes, cancelled } = await applyDoiFindings(findings, op);
    expect(cancelled).toBe(true);
    expect(b.saveTx).not.toHaveBeenCalled();
    expect(m.add).not.toHaveBeenCalled();
    expect(outcomes[0].error).toContain("cancelled");
    expect(outcomes[1].skipped).toContain("Cancelled");
  });

  it("never touches a group library or the Trash", async () => {
    const a = add({ DOI: "10.1000/wrong" });
    const b = add({ DOI: "10.1000/wrong2" });
    const findings = await scan();
    a.libraryID = 7; b.deleted = true;
    const { outcomes } = await applyDoiFindings(findings, beginOperation());
    expect(outcomes.map(o => !!o.skipped)).toEqual([true, true]);
    expect(log).not.toContain("save1");
    expect(log).not.toContain("save2");
    expect(m.add).not.toHaveBeenCalled();
  });
});
