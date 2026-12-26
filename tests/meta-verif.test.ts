import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/modules/api/crossref", () => ({ lookupCrossRefDOI: vi.fn(), searchCrossRef: vi.fn() }));
vi.mock("../src/modules/api/europepmc", () => ({ searchEuropePMC: vi.fn() }));
vi.mock("../src/modules/api/pubmed", () => ({ searchPubMed: vi.fn() }));
vi.mock("../src/modules/api/doaj", () => ({ searchDOAJ: vi.fn() }));
vi.mock("../src/modules/api/open-library", () => ({ searchOpenLibrary: vi.fn() }));
vi.mock("../src/modules/api/google-books", () => ({ searchGoogleBooks: vi.fn() }));
vi.mock("../src/modules/search-orchestrator", () => ({ orchestrateSearch: vi.fn() }));
vi.mock("../src/modules/preferences", () => ({ isAutoDownloadPDF: () => false, getDisabledSources: () => [] }));
vi.mock("../src/modules/api/web-page", () => ({ translatorItemForSaving: vi.fn() }));

import { lookupCrossRefDOI, searchCrossRef } from "../src/modules/api/crossref";
import { searchEuropePMC } from "../src/modules/api/europepmc";
import { searchPubMed } from "../src/modules/api/pubmed";
import { searchDOAJ } from "../src/modules/api/doaj";
import { searchOpenLibrary } from "../src/modules/api/open-library";
import { searchGoogleBooks } from "../src/modules/api/google-books";
import { updateSingleItem } from "../src/modules/item-updater";
import { findMatch } from "../src/modules/auto-updater";
import { addToZotero } from "../src/modules/zotero-bridge";
import { contradicts, coversPages, factsOf, samePerson, shareAuthor, titleMatchIsSameWork } from "../src/modules/utils/match";
import { titlesAgree } from "../src/modules/utils/doi";
import { au, createItem, installZotero, rec, resp } from "./meta-helpers";

const P = (firstName: string, lastName: string) => ({ firstName, lastName });
const all = [searchCrossRef, searchEuropePMC, searchPubMed, searchDOAJ, lookupCrossRefDOI, searchOpenLibrary, searchGoogleBooks];
const err = (status: number) => new Error(`HTTP GET x failed with status code ${status}`);
beforeEach(() => {
  installZotero();
  for (const f of all) vi.mocked(f as any).mockReset().mockResolvedValue(resp());
});

const TITLE = "Forensic pathology of blunt trauma";
async function reused(fields: Record<string, string>, creators: any[], paper: Record<string, any>, type = "journalArticle") {
  const item = createItem(type, { title: TITLE, date: "2020", ...fields }, creators, 7);
  installZotero([item]);
  const hit = await addToZotero(rec({ title: item.fields.title, year: 2020, ...paper }) as any, true);
  return hit === item;
}

describe("META-01 name-only authors (D2)", () => {
  it("does not reuse a namesake's item", async () => {
    expect(await reused({}, [P("John", "Smith")], { authors: [{ name: "Anna Smith" }] })).toBe(false);
    expect(shareAuthor([P("Ion", "Pop")], [{ name: "Anna Pop" }])).toBe(false);
    expect(shareAuthor([P("John", "Court")], [{ name: "Anna Court" }])).toBe(false);
  });
  it("still recognises the same person and corporate names", () => {
    for (const name of ["John Smith", "Smith J", "Smith, John", "J. Smith"]) {
      expect(shareAuthor([P("John", "Smith")], [{ name }]), name).toBe(true);
    }
    expect(shareAuthor([P("", "Иванов")], [{ name: "Иванов И" }])).toBe(true);
    expect(shareAuthor([{ lastName: "World Health Organization" }], [{ name: "World Health Organization" }])).toBe(true);
  });
});

describe("META-01/08 same person written differently (D6)", () => {
  it.each([
    [P("Lars", "Sørensen"), P("Lars", "Sorensen")],
    [P("Jian-Ping", "Li"), P("Jianping", "Li")],
    [P("John", "Smith Jr."), P("John", "Smith")],
    [P("Călin", "Popescu-Tăriceanu"), P("C", "Popescu")],
    [P("Gabriel", "García Márquez"), P("G", "García")],
    [P("Иван", "Иванов"), P("I", "Ivanov")],
  ])("%o = %o", (a, b) => {
    expect(samePerson(a, b)).toBe(true);
    expect(samePerson(b, a)).toBe(true);
  });
  it("keeps different people apart", () => {
    expect(samePerson(P("Иван", "Петров"), P("I", "Ivanov"))).toBe(false);
    expect(samePerson(P("Mike", "Smith"), P("Michael", "Smith"))).toBe(false);
    expect(samePerson(P("A", "van der Berg"), P("A", "van"))).toBe(false);
  });
  it("reuses a library preprint for a record that names no type", async () => {
    expect(await reused({}, [P("John", "Smith")], { authors: [au("Smith", "John")] }, "preprint")).toBe(true);
    expect(await reused({}, [P("John", "Smith")], { authors: [au("Smith", "John")], volume: "4", pages: "1-9" }, "preprint")).toBe(false);
  });
  it("reuses an undated statute", async () => {
    const title = "Legea nr. 95/2006 privind reforma";
    expect(await reused({ title, date: "" }, [], {
      itemType: "statute", year: 2006, authors: [{ name: "Parlamentul României", isCorporate: true }],
    }, "statute")).toBe(true);
  });
});

describe("META-07 other editions, types and journals (D8)", () => {
  const knight = [P("B", "Knight")];
  const authors = [au("Knight", "B")];
  it("does not reuse another book edition", async () => {
    expect(await reused({ edition: "2nd", publisher: "CRC" }, knight, { itemType: "book", year: 2021, journal: "CRC", authors }, "book")).toBe(false);
    expect(titleMatchIsSameWork(factsOf(createItem("book", { title: TITLE, date: "2020", edition: "2nd" }, knight)),
      { title: TITLE, year: 2020, itemType: "book", edition: "3", authors })).toBe(false);
    expect(await reused({ edition: "2nd" }, knight, { itemType: "book", authors }, "book")).toBe(true);
  });
  it("does not reuse an article for a chapter", async () => {
    expect(await reused({}, knight, { itemType: "bookSection", authors })).toBe(false);
  });
  it("does not reuse another journal's article when a DOI is missing", async () => {
    expect(await reused({ publicationTitle: "BMJ", DOI: "10.1/abc" }, knight, { journal: "JAMA", authors })).toBe(false);
  });
  it("knows journal abbreviations", async () => {
    expect(await reused({ publicationTitle: "New England Journal of Medicine" }, knight, { journal: "N Engl J Med", authors })).toBe(true);
    expect(await reused({ publicationTitle: "JAMA" }, knight, { journal: "Journal of the American Medical Association", authors })).toBe(true);
  });
});

const L = "Management of blunt abdominal trauma in elderly patients admitted to regional emergency departments";
describe("META-07 near-identical titles of other works (D4)", () => {
  it.each([
    [L + ": Part I", L + ": Part II"],
    [L + " Part 1", L + " Part 2"],
    ["Statins are effective in older adults with heart failure", "Statins are not effective in older adults with heart failure"],
    ["Annual report 2019 of the institute of legal medicine", "Annual report 2020 of the institute of legal medicine"],
    [L, "Correction to " + L],
    [L, "Correction to “" + L + "”"],
    [L, "Correction for Smith et al., " + L],
    [L, "Addendum to: " + L],
  ])("%s / %s", (a, b) => {
    expect(titlesAgree(a, b)).toBe(false);
    expect(titlesAgree(b, a)).toBe(false);
  });
  it("leaves ordinary titles alone", () => {
    expect(titlesAgree("Correction of scoliosis in children", "Correction of scoliosis in children: a review")).toBe(true);
    expect(titlesAgree("Reply to all: email habits of clinicians", "Reply to all")).toBe(true);
    expect(titlesAgree(L + ": a cohort study", L)).toBe(true);
  });
});

const RO = "Consimțământul informat în chirurgia de urgență";
const EN = "Informed consent in emergency surgery";
const item = (f: Record<string, string> = {}, cr: any[] = [P("Ion", "Pop")]) =>
  createItem("journalArticle", { title: EN, DOI: "10.1234/a.97", date: "2020", publicationTitle: "Medicina", volume: "5", pages: "10-20", ...f }, cr, 5);
const R = (o: Record<string, any> = {}) =>
  rec({ title: EN, journal: "Other Journal", volume: "99", pages: "900-910", year: 2020, authors: [au("Pop", "Ion")], ...o });
const byDoi = (o: Record<string, any>) =>
  vi.mocked(lookupCrossRefDOI).mockResolvedValue(resp(R({ doi: "10.1234/a.97", journal: "Medicina", volume: "5", pages: "10-20", ...o })) as any);
const byTitle = (o: Record<string, any>) =>
  vi.mocked(searchCrossRef).mockResolvedValue(resp(R({ doi: "10.5281/zenodo.1", ...o })) as any);

async function outcome(mk: () => any) {
  const match = await findMatch(mk(), "journalArticle");
  const i = mk();
  const before = JSON.stringify([i.fields, i.names()]);
  const out = await updateSingleItem(i);
  return { match, i, out, unchanged: before === JSON.stringify([i.fields, i.names()]) };
}

describe("META-02 translated records keep the DOI (D3)", () => {
  it("pages alone are not a contradiction, nor are other scripts or special letters", () => {
    expect(contradicts(factsOf(item()), R({ pages: "e12", journal: "Medicina" }))).toBe(false);
    expect(contradicts(factsOf(item({}, [P("И", "Петров")])), R({ journal: "Medicina", authors: [au("Wang", "L")] }))).toBe(false);
  });
  it.each([
    ["Cyrillic item, English record", { title: "Судебная медицина и биоэтика" }, [P("И", "Иванов")],
      { title: "Forensic medicine and bioethics", authors: [au("Ivanov", "I")] }],
    ["Romanian item, pages in another form", { title: RO }, [P("Ion", "Pop")], { pages: "e12" }],
    ["Sørensen against Sorensen", { title: RO }, [P("Lars", "Sørensen")], { authors: [au("Sorensen", "Lars")] }],
  ])("%s", async (_n, fields, cr, record) => {
    byDoi(record);
    byTitle({ title: fields.title, authors: cr.map(c => au(c.lastName, c.firstName)), journal: "Zenodo" });
    const r = await outcome(() => item(fields, cr));
    expect(r.match.lookup).not.toBe("contradiction");
    expect(r.match.certain).toBe(false);
    expect(r.i.fields.DOI).toBe("10.1234/a.97");
    expect(r.i.fields.pages).toBe("10-20");
  });
});

describe("META-07 certain is false for another work (D4)", () => {
  it.each([
    ["Part II under Part I's DOI", L + ": Part I", L + ": Part II"],
    ["a correction notice", EN, "Correction to “" + EN + "”"],
  ])("%s", async (_n, title, other) => {
    byDoi({ title: other });
    const r = await outcome(() => item({ title }));
    expect(r.match.certain).toBe(false);
    expect(r.unchanged).toBe(true);
  });
  it("Part II found by title for a Part I item without DOI", async () => {
    byTitle({ title: L + ": Part II" });
    const r = await outcome(() => item({ title: L + ": Part I", DOI: "" }));
    expect(r.match.paper).toBeNull();
    expect(r.unchanged).toBe(true);
  });
});

describe("META-02 conflicting or unconfirmed identifiers (D5)", () => {
  beforeEach(() => { vi.mocked(lookupCrossRefDOI).mockRejectedValue(err(429)); });
  const epmcByDoi = (o: Record<string, any>) => vi.mocked(searchEuropePMC).mockImplementation(
    async (q: any) => (/10\.1234/.test(q.query) ? resp() : resp(R(o))) as any);

  it("title hit without DOI from another journal", async () => {
    epmcByDoi({});
    const r = await outcome(() => item());
    expect(r.match.certain).toBe(false);
    expect(r.unchanged).toBe(true);
  });
  it("DOI-less record in the DOI query is not a DOI match", async () => {
    vi.mocked(searchEuropePMC).mockImplementation(async (q: any) => (/10\.1234/.test(q.query) ? resp(R({ year: 2012 })) : resp()) as any);
    const r = await outcome(() => item());
    expect(r.match.matchedBy).toBe("title");
    expect(r.match.certain).toBe(false);
    expect(r.unchanged).toBe(true);
  });
  it("PMID record carries another DOI", async () => {
    vi.mocked(searchPubMed).mockResolvedValue(resp(R({ doi: "10.9999/b.264", pmid: "111" })) as any);
    const r = await outcome(() => item({ extra: "PMID: 111" }));
    expect(r.match.certain).toBe(false);
    expect(r.match.lookup).toBe("no-answer");
    expect(r.unchanged).toBe(true);
  });
  it("three-way conflict", async () => {
    byDoi({ title: "Quantum field theory primer", year: 2001, authors: [au("Else", "X")] });
    vi.mocked(lookupCrossRefDOI).mockResolvedValue(resp(rec({ title: "Quantum field theory primer", doi: "10.1234/a.97", year: 2001, authors: [au("Else", "X")] })) as any);
    vi.mocked(searchPubMed).mockResolvedValue(resp(R({ doi: "10.9999/b.264", pmid: "111" })) as any);
    byTitle({ doi: "10.7777/c.1" });
    const r = await outcome(() => item({ extra: "PMID: 111" }));
    expect(r.match.certain).toBe(false);
    expect(r.i.fields.DOI).toBe("10.1234/a.97");
    expect(r.i.fields.volume).toBe("5");
  });
  it("namesake found by title for an item without DOI", async () => {
    byTitle({ doi: "10.8/n", authors: [au("Pop", "Anna")] });
    const r = await outcome(() => item({ DOI: "" }));
    expect(r.match.paper).toBeNull();
    expect(r.unchanged).toBe(true);
  });
  it("name-only namesake under the item's DOI overwrites nothing", async () => {
    byDoi({ authors: [{ name: "Anna Pop" }], volume: "77" });
    const r = await outcome(() => item());
    expect(r.match.certain).toBe(false);
    expect(r.i.fields.volume).toBe("5");
  });
});

describe("META-04 a first page does not replace a range (D7)", () => {
  it("coversPages", () => {
    expect(coversPages("10-20", "10")).toBe(true);
    expect(coversPages("1023-30", "1023-1030")).toBe(true);
    expect(coversPages("10", "10-20")).toBe(false);
    expect(coversPages("100-20", "10")).toBe(false);
  });
  it("in AutoUpdate Item", async () => {
    byDoi({ pages: "10" });
    const r = await outcome(() => item());
    expect(r.i.fields.pages).toBe("10-20");
  });
});

describe("META-01 only regular items are reused (D9)", () => {
  it("skips an attachment with the same title", async () => {
    const att = createItem("attachment", { title: TITLE }, [], 9);
    att.isRegularItem = () => false;
    installZotero([att]);
    const hit = await addToZotero(rec({ title: TITLE, authors: [] }) as any, true);
    expect(hit).not.toBe(att);
  });
  it("finds a statute that differs only in cedilla against comma below", async () => {
    const statute = createItem("statute", { nameOfAct: "Legea privind reforma în domeniul sănătăţii", date: "2006" }, [], 9);
    const base = statute.getField;
    statute.getField = (f: string) => base(f === "title" ? "nameOfAct" : f);
    installZotero([statute]);
    Object.assign((globalThis as any).Zotero, {
      ItemFields: { getID: (n: string) => n },
      DB: { queryAsync: async (_q: string, args: any[]) =>
        args.includes("nameOfAct") ? [{ itemID: 9, value: statute.fields.nameOfAct }] : [] },
    });
    (globalThis as any).Zotero.Items.getAsync = async (ids: number[]) => ids.map(() => statute);
    const hit = await addToZotero(rec({ title: "Legea privind reforma în domeniul sănătății", itemType: "statute", year: 2006, authors: [] }) as any, true);
    expect(hit).toBe(statute);
  });
});
