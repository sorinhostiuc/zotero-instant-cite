/** Second verifier round: N1 to N5. */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/modules/api/crossref", () => ({ lookupCrossRefDOI: vi.fn(), searchCrossRef: vi.fn() }));
vi.mock("../src/modules/api/europepmc", () => ({ searchEuropePMC: vi.fn() }));
vi.mock("../src/modules/api/pubmed", () => ({ searchPubMed: vi.fn() }));
vi.mock("../src/modules/api/doaj", () => ({ searchDOAJ: vi.fn() }));
vi.mock("../src/modules/api/open-library", () => ({ searchOpenLibrary: vi.fn(async () => ({ results: [] })) }));
vi.mock("../src/modules/api/google-books", () => ({ searchGoogleBooks: vi.fn(async () => ({ results: [] })) }));
vi.mock("../src/modules/search-orchestrator", async (orig) => ({ ...(await orig<any>()), orchestrateSearch: vi.fn() }));
vi.mock("../src/modules/preferences", () => ({ isAutoDownloadPDF: () => false, getDisabledSources: () => [] }));
vi.mock("../src/modules/api/web-page", () => ({ translatorItemForSaving: vi.fn() }));
import { lookupCrossRefDOI, searchCrossRef } from "../src/modules/api/crossref";
import { searchEuropePMC } from "../src/modules/api/europepmc";
import { searchPubMed } from "../src/modules/api/pubmed";
import { searchDOAJ } from "../src/modules/api/doaj";
import { orchestrateSearch } from "../src/modules/search-orchestrator";
import { updateSingleItem } from "../src/modules/item-updater";
import { applyAutoUpdates, findAndMergeUpdates, findMatch } from "../src/modules/auto-updater";
import { addToZotero } from "../src/modules/zotero-bridge";
import { containerAgrees, samePerson, shareAuthor, titleMatchIsSameWork } from "../src/modules/utils/match";
import { titlesAgree } from "../src/modules/utils/doi";
import { isCorporateAuthor } from "../src/modules/utils/names";
import { au, createItem, installZotero, rec, resp } from "./meta-helpers";

beforeEach(() => {
  installZotero();
  for (const f of [searchCrossRef, searchEuropePMC, searchPubMed, searchDOAJ, lookupCrossRefDOI]) {
    vi.mocked(f).mockReset().mockResolvedValue(resp() as any);
  }
});

const P = (firstName: string, lastName: string) => ({ firstName, lastName });
const title = "Informed consent in emergency surgery";
const item = (f: any = {}, cr: any[] = [P("Ion", "Pop")]) => createItem("journalArticle", {
  title, DOI: "10.1234/a.97", date: "2020", publicationTitle: "Medicina", volume: "5", pages: "10-20", ...f,
}, cr, 5);
const bare = { DOI: "", volume: "", pages: "", publicationTitle: "" };
const same = { journal: "Medicina", volume: "5", pages: "10-20" };
const none = { journal: undefined, volume: undefined, pages: undefined };
const record = (o: any) => resp(rec({ title, year: 2020, authors: [au("Pop", "Ion")], ...o })) as any;
const byDoi = (o: any) => vi.mocked(lookupCrossRefDOI).mockResolvedValue(record({ doi: "10.1234/a.97", ...same, ...o }));
const hit = (o: any) => vi.mocked(searchCrossRef).mockResolvedValue(record({
  doi: "10.5281/zenodo.1", journal: "Other Journal", volume: "99", pages: "900-910", ...o,
}));

/** Runs updateSingleItem and expects the item untouched, with the proposal shown. */
async function untouched(i: any, shown: string) {
  const before = { ...i.fields };
  const names = i.names();
  const out = await updateSingleItem(i);
  expect(i.fields).toEqual(before);
  expect(i.names()).toEqual(names);
  expect(i.saveTx).not.toHaveBeenCalled();
  expect(out.join(" ")).toContain(shown);
}

describe("N1 a title hit elsewhere or in a repository is not the same work", () => {
  const wrong = { title: "Quantum field theory primer", year: 2001, authors: [au("Else", "X")], journal: "Phys" };

  it("replaces a disproved DOI when both journals are there and agree", async () => {
    byDoi(wrong);
    hit({ ...same, doi: "10.1234/right" });
    const i = item();
    await updateSingleItem(i);
    expect(i.fields.DOI).toBe("10.1234/right");
  });

  it.each([
    ["a Zenodo copy", { journal: "Zenodo", volume: undefined, pages: undefined }],
    ["a preprint without journal", { ...none, doi: "10.1101/2020.1" }],
    ["a record typed as preprint", { ...none, journal: "medRxiv", itemType: "preprint", doi: "10.1101/2020.1" }],
    ["a record without journal", { ...none, doi: "10.1234/right" }],
    ["another journal", { doi: "10.1234/right" }],
  ])("keeps the DOI against %s", async (_n, other) => {
    byDoi(wrong);
    hit(other);
    const i = item();
    expect((await findMatch(i, "journalArticle") as any).certain).toBe(false);
    await updateSingleItem(i);
    expect(i.fields.DOI).toBe("10.1234/a.97");
    expect(i.saveTx).not.toHaveBeenCalled();
  });

  it.each([
    ["another journal and pages", { doi: "10.8/z" }],
    ["a Crossref preprint", { ...none, doi: "10.1101/2020.1" }],
    ["a medRxiv record", { ...none, journal: "medRxiv", doi: "10.1101/2020.1" }],
  ])("does not give an article without DOI that of %s", async (_n, other) => {
    hit(other);
    await untouched(item({ DOI: "" }), other.doi);
  });

  it("still updates a preprint item from its preprint record", async () => {
    hit({ ...none, journal: "medRxiv", itemType: "preprint", doi: "10.1101/2020.1" });
    const i = createItem("preprint", { title, date: "2020" }, [P("Ion", "Pop")]);
    await updateSingleItem(i);
    expect(i.fields.DOI).toBe("10.1101/2020.1");
  });

  const russian = { title: "Судебная медицина и биоэтика", publicationTitle: "Судебно-медицинская экспертиза" };
  it.each([["Zenodo", { journal: "Zenodo" }], ["no journal", none]])(
    "keeps a correct DOI of a translated record, title hit with %s", async (_n, other) => {
      byDoi({ title: "Forensic medicine and bioethics", journal: "Sudebno-meditsinskaya ekspertiza", pages: "45", authors: [au("Ivanov", "I")] });
      hit({ title: russian.title, authors: [au("Иванов", "И")], ...other });
      const i = item(russian, [P("И", "Иванов")]);
      await updateSingleItem(i);
      expect(i.fields.DOI).toBe("10.1234/a.97");
      expect(i.saveTx).not.toHaveBeenCalled();
    });
});

describe("N4 nothing from an uncertain match is written unseen", () => {
  it("writes an ordinary certain title hit", async () => {
    hit({ ...same, doi: "10.1234/a.97", issue: "3" });
    const i = item({ ...bare, publicationTitle: "Medicina" });
    await updateSingleItem(i);
    expect([i.fields.DOI, i.fields.volume, i.fields.issue]).toEqual(["10.1234/a.97", "5", "3"]);
  });

  it.each([
    ["the year is one off", item({ ...bare, publicationTitle: "Medicina" }), { ...same, year: 2021 }],
    ["the item has no authors", item(bare, []), same],
    ["somebody else's same title", item(bare, []), { journal: "Other Journal" }],
    ["the record is decades older", item(bare), { year: 1995 }],
  ])("only proposes it when %s", async (_n, i, other) => {
    hit({ doi: "10.8/z", ...other });
    await untouched(i, "10.8/z");
  });

  it("adds no DOI or place from a PMID record by other authors", async () => {
    vi.mocked(searchPubMed).mockResolvedValue(record({ doi: "10.8/z", pmid: "123", authors: [au("Else", "X")], ...same }));
    await untouched(item({ ...bare, extra: "PMID: 123" }), "10.8/z");
  });

  it("AutoUpdate holds back an uncertain title hit until it is accepted", async () => {
    const paper = rec({ title, year: 2020, authors: [au("Pop", "Ion")] }) as any;
    vi.mocked(orchestrateSearch).mockResolvedValue({ papers: [rec({ title, year: 2021, authors: [au("Pop", "Ion")], doi: "10.8/z", ...same })] } as any);
    const result = await findAndMergeUpdates(paper);
    for (const mode of ["silent", "hybrid"] as const) {
      const i = item(bare);
      const review = applyAutoUpdates(i, result, mode);
      expect(i.fields).toMatchObject(bare);
      expect(review.map(d => d.field)).toContain("doi");
    }
    const i = item(bare);
    applyAutoUpdates(i, result, "preview", new Set(["doi"]));
    expect(i.fields.DOI).toBe("10.8/z");
  });

  it("AutoUpdate takes a certain value over an uncertain one", async () => {
    const paper = rec({ title, year: 2020, authors: [au("Pop", "Ion")], doi: "10.1234/a.97" }) as any;
    vi.mocked(orchestrateSearch).mockResolvedValue({ papers: [
      rec({ title, year: 2023, authors: [au("Pop", "Ion")], volume: "77" }),
      rec({ title, year: 2020, authors: [au("Pop", "Ion")], doi: "10.1234/a.97", volume: "5" }),
    ] } as any);
    const i = item(bare);
    applyAutoUpdates(i, await findAndMergeUpdates(paper), "silent");
    expect(i.fields.volume).toBe("5");
  });
});

describe("N2 true duplicates are reused", () => {
  const T = "Forensic pathology of blunt trauma";
  const reused = async (fields: any, paper: any, type = "journalArticle") => {
    const own = createItem(type, { title: T, date: "2020", ...fields }, [P("John", "Smith")], 7);
    installZotero([own]);
    const got = await addToZotero(rec({ title: T, year: 2020, authors: [au("Smith", "J")], ...paper }) as any, true).catch(() => null);
    return got === own;
  };

  it.each([
    ["J Natl Cancer Inst", "Journal of the National Cancer Institute"],
    ["Proc Natl Acad Sci U S A", "Proceedings of the National Academy of Sciences"],
    ["PNAS", "Proceedings of the National Academy of Sciences of the United States of America"],
    ["Dtsch Med Wochenschr", "Deutsche Medizinische Wochenschrift"],
    ["The Lancet", "Lancet (London, England)"],
    ["Science", "Science (New York, N.Y.)"],
    ["British Medical Journal", "BMJ (Clinical research ed.)"],
    ["NEJM", "The New England Journal of Medicine"],
    ["J Forensic Leg Med", "Journal of Forensic and Legal Medicine"],
    ["Cochrane Database Syst Rev", "Cochrane Database of Systematic Reviews"],
  ])("%s", async (mine, theirs) => {
    expect(await reused({ publicationTitle: mine }, { journal: theirs })).toBe(true);
  });

  it.each([
    ["Medicina", "Medicine"],
    ["J Clin Pathol", "J Clin Psychol"],
    ["Journal of Clinical Pathology", "Journal of Clinical Psychology"],
    ["Medicina (B Aires)", "Medicina (Kaunas)"],
  ])("%s is not %s", (a, b) => expect(containerAgrees(a, b)).toBe(false));

  it("a book one year apart from the same publisher", async () => {
    expect(await reused({ date: "2019", publisher: "CRC Press" }, { itemType: "book", journal: "CRC Press" }, "book")).toBe(true);
    expect(await reused({ date: "2019", publisher: "CRC Press", edition: "2" }, { itemType: "book", journal: "CRC Press", zoteroJSON: { edition: "3" } }, "book")).toBe(false);
    expect(await reused({ date: "2019", publisher: "CRC Press" }, { itemType: "book", journal: "Springer" }, "book")).toBe(false);
  });

  it.each([
    ["Outcomes in 10,000 patients with trauma", "Outcomes in 10000 patients with trauma"],
    ["Autopsy rates 2010-19 in Romania", "Autopsy rates 2010–2019 in Romania"],
    ["Type II diabetes and sudden death", "Type 2 diabetes and sudden death"],
  ])("%s = %s", (a, b) => expect(titlesAgree(a, b)).toBe(true));
});

describe("N3 names in comparisons", () => {
  it.each(["Ana Betancourt", "Anna Courtney"])("%s is a person", name => {
    const [first, last] = name.split(" ");
    expect(shareAuthor([P(first, last)], [{ name }])).toBe(true);
  });
  it("Müller and Mueller are one surname", () => {
    expect(samePerson(P("Hans", "Müller"), P("H", "Mueller"))).toBe(true);
    expect(samePerson(P("Hans", "Muller"), P("Hans", "Mueller"))).toBe(false);
  });
  it("writes such a person as a person", () => expect(isCorporateAuthor("Ana Betancourt")).toBe(false));
  it("still knows a court", () => expect(shareAuthor([P("John", "Court")], [{ name: "Supreme Court" }])).toBe(false));
});

describe("N5 repository copies in reuse", () => {
  const own = { title, creators: [P("Ion", "Pop")], year: 2020, container: "BMJ" };
  it.each([
    { doi: "10.1101/2020.01.01" }, { journal: "bioRxiv" }, { doi: "10.5281/zenodo.4" },
  ])("an article is not %j", other => {
    expect(titleMatchIsSameWork(own, { title, authors: [au("Pop", "Ion")], year: 2020, ...other })).toBe(false);
  });
});
