import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ search: vi.fn(), preview: vi.fn(), add: vi.fn(), find: vi.fn() }));
vi.mock("../src/modules/search-orchestrator", async (orig) => ({ ...(await orig<any>()), orchestrateSearch: m.search }));
vi.mock("../src/modules/auto-updater", async (orig) => ({ ...(await orig<any>()), showPreviewModal: m.preview }));
vi.mock("../src/modules/zotero-bridge", async (orig) => ({ ...(await orig<any>()), addToZotero: m.add, findExisting: m.find }));

import { beginOperation } from "../src/modules/lifecycle";
import { runSingleUpdate } from "../src/modules/single-update";
import { deduplicateResults } from "../src/modules/utils/deduplicator";
import { au, createItem, installFiles, installZotero, rec } from "./meta-helpers";

const TITLE = "Outcomes of hip fracture surgery in older adults";
const files = new Map<string, string>();
let library: any[];

function make(fields: Record<string, string>, creators: any[], id: number, type = "journalArticle"): any {
  const item = createItem(type, fields, creators, id);
  return Object.assign(item, {
    key: "K" + id, libraryID: 1,
    getUsedFields: () => Object.keys(item.fields).filter(f => item.fields[f]),
    clone: () => make({ ...item.fields }, item.getCreators(), 900, item.itemType),
  });
}
function add(fields: Record<string, string>, creators: any[] = [{ firstName: "Ana", lastName: "Ionescu" }]) {
  const item = make({ title: TITLE, ...fields }, creators, library.length + 1);
  library.push(item);
  m.find.mockResolvedValue(item);
  return item;
}
const paper = (o: Record<string, any> = {}) => rec({ title: TITLE, authors: [au("Ionescu", "Ana")], year: 2020, ...o });
const answer = (...papers: any[]) => m.search.mockResolvedValue({ papers });
const run = (p: any, mode: any, op = beginOperation()) => runSingleUpdate(p, {} as any, mode, op, () => undefined);

beforeEach(() => {
  library = [];
  files.clear();
  installZotero(library);
  installFiles(files);
  (globalThis as any).Zotero.Items.getByLibraryAndKey = (_: number, key: string) => library.find(i => i.key === key) || false;
  for (const f of Object.values(m)) f.mockReset();
  m.find.mockResolvedValue(null);
  m.preview.mockResolvedValue(null);
  m.add.mockImplementation(async (p: any) => {
    const item = make({ title: p.title, volume: p.volume ?? "" }, [{ firstName: "Ana", lastName: "Ionescu" }], library.length + 1);
    library.push(item);
    return item;
  });
});

describe("AutoUpdate for one item", () => {
  it("does not add the paper when the preview is cancelled", async () => {
    answer(paper({ doi: "10.1000/a", volume: "12" }));
    expect((await run(paper({ doi: "10.1000/a" }), "preview")).status).toBe("cancelled");
    expect(m.preview).toHaveBeenCalled();
    expect(m.add).not.toHaveBeenCalled();
  });

  it("does not add the paper when the journal cannot be written, and says why", async () => {
    answer(paper({ doi: "10.1000/a", volume: "12" }));
    m.preview.mockResolvedValue(new Set(["volume"]));
    (globalThis as any).Zotero.File.putContentsAsync = async () => { throw new Error("disk full"); };
    await expect(run(paper({ doi: "10.1000/a" }), "preview")).rejects.toThrow("Nothing was changed");
    expect(m.preview).toHaveBeenCalled();
    expect(m.add).not.toHaveBeenCalled();
  });

  it("silent applies certain changes only, says what changed and keeps the old values", async () => {
    const item = add({ DOI: "10.1000/a", publicationTitle: "Lancet" });
    answer(paper({ doi: "10.1000/a", journal: "The Lancet", issue: "3", statedType: "journalArticle" }));
    const done = await run(paper({ doi: "10.1000/a", journal: "Lancet" }), "silent");
    expect([item.fields.publicationTitle, item.fields.issue]).toEqual(["The Lancet", "3"]);
    expect(m.preview).not.toHaveBeenCalled();
    expect(done.lines.join("\n")).toContain("publicationTitle: Lancet → The Lancet");
    expect([...files.values()][0]).toContain('"old": "Lancet"');
  });

  it("silent does not overwrite a value the search card did not show", async () => {
    const item = add({ DOI: "10.1000/a", volume: "77" });
    answer(paper({ doi: "10.1000/a", volume: "12" }));
    await run(paper({ doi: "10.1000/a" }), "silent");
    expect(item.fields.volume).toBe("77");
    expect(m.preview.mock.calls[0][1]).toEqual([expect.objectContaining({ field: "volume", oldValue: "77", uncertain: true })]);
  });

  it("silent holds back another ISSN, as the item menu does", async () => {
    const item = add({ DOI: "10.1000/a", ISSN: "1111-1111" });
    answer(paper({ doi: "10.1000/a", issn: "2222-2222", issue: "3" }));
    const done = await run(paper({ doi: "10.1000/a" }), "silent");
    expect([item.fields.ISSN, item.fields.issue]).toEqual(["1111-1111", "3"]);
    expect(done).toMatchObject({ applied: 1, heldBack: 1 });
  });

  it("silent never writes a record that is only similar, it asks", async () => {
    const item = add({ volume: "11" });
    answer(paper({ year: 0, authors: [], volume: "12", doi: "10.1000/other" }));
    const done = await run(paper({ year: 0, authors: [] }), "silent");
    expect(item.saveTx).not.toHaveBeenCalled();
    expect(m.preview.mock.calls[0][1].every((d: any) => d.uncertain)).toBe(true);
    expect(done.status).toBe("cancelled");
  });

  // The library's own row with this DOI absorbs the online one, authors included.
  const answerWithLibrary = (own: any, online: any) => m.search.mockImplementation(async (o: any) =>
    ({ papers: deduplicateResults([...(!o.sources || o.sources.includes("Zotero") ? [own] : []), online]) }));
  const stranger = (o: Record<string, any> = {}) =>
    paper({ doi: "10.1000/a", authors: [au("Stranger", "Zoe")], volume: "7", sources: ["CrossRef"], ...o });

  it("silent asks when the item's DOI belongs to a work by other authors", async () => {
    const item = add({ DOI: "10.1000/a" });
    const own = paper({ doi: "10.1000/a", _zoteroItemId: item.id, sources: ["Zotero"] });
    answerWithLibrary(own, stranger());
    const done = await run(own, "silent");
    expect(item.saveTx).not.toHaveBeenCalled();
    expect(m.preview.mock.calls[0][1]).toEqual([expect.objectContaining({ field: "volume", uncertain: true })]);
    expect(done.heldBack).toBe(1);
  });

  it.each([["library", false], ["completed online", true]])(
    "asks in every mode when the DOI belongs to another work of the same author and year: %s card", async (_, mixed) => {
      const item = add({ DOI: "10.1000/a", date: "2020" });
      const own = paper({ doi: "10.1000/a", _zoteroItemId: item.id, sources: ["Zotero"] });
      const online = paper({ title: "Bone density of saints and sinners in rural parishes of the north", doi: "10.1000/a", volume: "7", pages: "1-9", journal: "Other Journal", sources: ["CrossRef"], statedType: "journalArticle" });
      for (const mode of ["silent", "hybrid", "preview"]) {
        answer(online);
        m.preview.mockClear();
        const [card] = mixed ? deduplicateResults([own, { ...online }]) : [own];
        await run({ ...card, _zoteroItemId: item.id, sources: mixed ? ["Zotero", "CrossRef"] : ["Zotero"] }, mode);
        expect(item.saveTx).not.toHaveBeenCalled();
        const rows = m.preview.mock.calls[0][1];
        expect(rows.map((r: any) => r.field)).toEqual(expect.arrayContaining(["title", "volume", "pages"]));
        expect(rows.every((r: any) => r.uncertain)).toBe(true);
      }
    });

  it("silent still fills the gaps under a shortened title or one with markup", async () => {
    for (const title of [TITLE + ": a cohort study", "Outcomes of <i>hip fracture</i> surgery in older adults"]) {
      const item = add({ DOI: "10.1000/a", date: "2020" });
      answer(paper({ title, doi: "10.1000/a", volume: "7", sources: ["CrossRef"], statedType: "journalArticle" }));
      await run(paper({ doi: "10.1000/a", _zoteroItemId: item.id, sources: ["Zotero"] }), "silent");
      expect(item.fields.volume).toBe("7");
    }
  });

  it.each([
    ["Sepsis", "Sepsis in marathon runners", false],
    ["Law", "Outlaw heroes", false],
    ["Sepsis", "Sepsis", true],
    ["Law &amp; ethics", "Law and Ethics", true],
    ["Post-mortem changes", "Postmortem changes", true],
    ["Sepsis in marathon runners", "Sepsis in marathon runners: a cohort study", true],
  ])("silent, under one DOI: %s / %s, written: %s", async (mine, theirs, written) => {
    const item = add({ title: mine, DOI: "10.1000/a", date: "2020" });
    answer(paper({ title: theirs, doi: "10.1000/a", volume: "7", sources: ["CrossRef"], statedType: "journalArticle" }));
    await run(paper({ title: mine, doi: "10.1000/a", _zoteroItemId: item.id, sources: ["Zotero"] }), "silent");
    expect(item.fields.volume ?? "").toBe(written ? "7" : "");
  });

  it.each([
    ["Medical law and ethics", "Medical law and ethics: principles and practice", true],
    ["Pathology", "Pathology: a modern introduction", false],
    ["Pathology", "Forensic Pathology", false],
    ["Medical law", "Bone density of saints", false],
  ])("finds a book by its ISBN with hyphens: %s / %s, written: %s", async (mine, theirs, written) => {
    const item = make({ title: mine, ISBN: "978-0-306-40615-7", date: "2020" }, [{ firstName: "Ana", lastName: "Ionescu" }], 1, "book");
    library.push(item); m.find.mockResolvedValue(item);
    answer(paper({ title: theirs, isbn: "9780306406157", itemType: "book", publisher: "Oxford", place: "Oxford", sources: ["OpenLibrary"], statedType: "book" }));
    await run(paper({ title: mine, isbn: "978-0-306-40615-7", itemType: "book", _zoteroItemId: item.id, sources: ["Zotero"] }), "silent");
    expect(item.fields.place ?? "").toBe(written ? "Oxford" : "");
  });

  it("asks for each book when the field holds two ISBNs", async () => {
    const isbn = "978-0-306-40615-7 0-19-852663-6";
    const item = make({ title: "Medical law and ethics", ISBN: isbn, date: "2020" }, [{ firstName: "Ana", lastName: "Ionescu" }], 1, "book");
    library.push(item); m.find.mockResolvedValue(item);
    answer(paper({ title: "Medical law and ethics", isbn: "9780198526636", itemType: "book", place: "Oxford", sources: ["OpenLibrary"], statedType: "book" }));
    await run(paper({ title: "Medical law and ethics", isbn, itemType: "book", _zoteroItemId: item.id, sources: ["Zotero"] }), "silent");
    expect(m.search.mock.calls.map(([asked]: any) => asked.query)).toEqual(expect.arrayContaining(["978-0-306-40615-7", "0-19-852663-6"]));
    expect(item.fields.place).toBe("Oxford");
  });

  it("judges the record by the item, not by a search card that already absorbed it", async () => {
    const item = add({ DOI: "10.1000/a" });
    const own = paper({ doi: "10.1000/a", _zoteroItemId: item.id, sources: ["Zotero"] });
    const online = stranger({ authors: [au("Stranger", "Zoe"), au("Other", "Max")] });
    answerWithLibrary(own, { ...online, issue: "3" });
    const [card] = deduplicateResults([own, online]);
    await run(card, "silent");
    expect(item.saveTx).not.toHaveBeenCalled();
    expect(m.preview.mock.calls[0][1].every((d: any) => d.uncertain)).toBe(true);
  });

  it("fills the gaps of the item, not of the card that the sources completed", async () => {
    const item = add({ DOI: "10.1000/a" });
    const own = paper({ doi: "10.1000/a", _zoteroItemId: item.id, sources: ["Zotero"] });
    const online = paper({ doi: "10.1000/a", volume: "7", issue: "2", sources: ["CrossRef"], statedType: "journalArticle" });
    const [card] = deduplicateResults([own, online]);
    expect(card.volume).toBe("7");
    answer(online);
    const done = await run(card, "silent");
    expect([item.fields.volume, item.fields.issue]).toEqual(["7", "2"]);
    expect(done.status).toBe("updated");
  });

  it("does not trust a title hit that was merged with a library row", async () => {
    const item = add({});
    const own = paper({ sources: ["Zotero"] });
    m.search.mockResolvedValue({ papers: [paper({ volume: "7", sources: ["Zotero", "CrossRef"] })] });
    await run({ ...own, _zoteroItemId: item.id }, "silent");
    expect(item.saveTx).not.toHaveBeenCalled();
  });

  it("silent reports what it held back next to what it wrote", async () => {
    const item = add({ DOI: "10.1000/a", volume: "77" });
    answer(paper({ doi: "10.1000/a", volume: "12", issue: "3" }));
    const done = await run(paper({ doi: "10.1000/a" }), "silent");
    expect([item.fields.volume, item.fields.issue]).toEqual(["77", "3"]);
    expect(done).toMatchObject({ status: "updated", applied: 1, heldBack: 1 });
    expect(done.lines.join("\n")).toContain("volume held back, uncertain: 77 → 12");
  });

  it("shows the item's own values and applies only the ticked field", async () => {
    const item = add({ DOI: "10.1000/a", volume: "77" });
    answer(paper({ doi: "10.1000/a", volume: "12", issue: "3" }));
    m.preview.mockResolvedValue(new Set(["volume"]));
    await run(paper({ doi: "10.1000/a" }), "preview");
    expect(m.preview.mock.calls[0][1].find((d: any) => d.field === "volume")).toMatchObject({ oldValue: "77", newValue: "12" });
    expect([item.fields.volume, item.fields.issue ?? ""]).toEqual(["12", ""]);
  });

  it("skips a value edited while the preview was open", async () => {
    const item = add({ DOI: "10.1000/a", volume: "11" });
    answer(paper({ doi: "10.1000/a", volume: "12" }));
    m.preview.mockImplementation(async () => { item.fields.volume = "99"; return new Set(["volume"]); });
    const done = await run(paper({ doi: "10.1000/a" }), "preview");
    expect(item.fields.volume).toBe("99");
    expect(done.status).toBe("skipped");
    expect(done.lines.join()).toContain("99");
  });

  it("saves nothing after Cancel, before or during the preview", async () => {
    const item = add({ DOI: "10.1000/a", volume: "11" });
    const op = beginOperation();
    m.search.mockImplementation(async () => { op.cancelled = true; return { papers: [paper({ doi: "10.1000/a", volume: "12" })] }; });
    await expect(run(paper({ doi: "10.1000/a" }), "silent", op)).rejects.toThrow();
    const later = beginOperation();
    answer(paper({ doi: "10.1000/a", volume: "12" }));
    m.preview.mockImplementation(async () => { later.cancelled = true; return new Set(["volume"]); });
    await expect(run(paper({ doi: "10.1000/a" }), "preview", later)).rejects.toThrow();
    expect(item.saveTx).not.toHaveBeenCalled();
  });

  it("leaves an item of a group library alone", async () => {
    const item = add({ DOI: "10.1000/a", volume: "11" });
    item.libraryID = 5;
    const done = await run(paper({ doi: "10.1000/a", _zoteroItemId: item.id }), "silent");
    expect(done).toMatchObject({ status: "skipped", lines: ["The item is in another library."] });
    expect(m.search).not.toHaveBeenCalled();
  });

  it("shows creator corrections as a row and applies them only when ticked", async () => {
    const item = add({ DOI: "10.1000/a" }, [{ firstName: "World Health", lastName: "Organization" }]);
    answer(paper({ doi: "10.1000/a", authors: [], volume: "12" }));
    m.preview.mockResolvedValue(new Set(["volume"]));
    await run(paper({ doi: "10.1000/a", authors: [] }), "preview");
    expect(m.preview.mock.calls[0][1].map((d: any) => d.field)).toContain("creators");
    expect(item.names()).toEqual(["World Health Organization"]);
    expect(item.getCreators()[0].firstName).toBe("World Health");
  });
});
