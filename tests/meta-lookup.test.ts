import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/modules/api/crossref", () => ({ lookupCrossRefDOI: vi.fn(), searchCrossRef: vi.fn() }));
vi.mock("../src/modules/api/europepmc", () => ({ searchEuropePMC: vi.fn() }));
vi.mock("../src/modules/api/pubmed", () => ({ searchPubMed: vi.fn() }));
vi.mock("../src/modules/api/doaj", () => ({ searchDOAJ: vi.fn() }));
vi.mock("../src/modules/search-orchestrator", async (orig) => ({ ...(await orig<any>()), orchestrateSearch: vi.fn() }));
vi.mock("../src/modules/preferences", () => ({ getDisabledSources: () => [] }));

import { lookupCrossRefDOI, searchCrossRef } from "../src/modules/api/crossref";
import { searchEuropePMC } from "../src/modules/api/europepmc";
import { searchPubMed } from "../src/modules/api/pubmed";
import { searchDOAJ } from "../src/modules/api/doaj";
import { orchestrateSearch } from "../src/modules/search-orchestrator";
import { updateSingleItem } from "../src/modules/item-updater";
import { applyAutoUpdates, findAndMergeUpdates, findMatch } from "../src/modules/auto-updater";
import { au, createItem, installZotero, rec, resp } from "./meta-helpers";

const title = "Informed consent in emergency surgery";
const doi = "10.1234/a.97";
const other = (o: Record<string, any> = {}) => rec({ title, doi: "10.9999/b.264", journal: "Other", volume: "9", pages: "1-9", year: 2020, authors: [au("Pop", "Ion")], ...o });
const make = (creators = [{ firstName: "Ion", lastName: "Pop" }], date = "2020") =>
  createItem("journalArticle", { title, DOI: doi, date, publicationTitle: "Medicina" }, creators);
const wrong = rec({ title: "Quantum field theory primer", doi, year: 2001, authors: [au("Else", "X")] });

beforeEach(() => {
  vi.clearAllMocks();
  installZotero();
  for (const f of [searchCrossRef, searchEuropePMC, searchPubMed, searchDOAJ, lookupCrossRefDOI]) {
    vi.mocked(f).mockResolvedValue(resp() as any);
  }
});

const failures: Array<[string, string, () => void]> = [
  ["timeout", "no-answer", () => vi.mocked(lookupCrossRefDOI).mockRejectedValue(new Error("HTTP GET x timed out"))],
  ["429", "no-answer", () => vi.mocked(lookupCrossRefDOI).mockRejectedValue(new Error("HTTP GET x failed with status code 429"))],
  ["404", "not-found", () => vi.mocked(lookupCrossRefDOI).mockRejectedValue(new Error("HTTP GET x failed with status code 404"))],
  ["empty answer", "not-found", () => {}],
];

describe.each(failures)("META-02 DOI lookup %s", (_n, lookup, arrange) => {
  beforeEach(() => {
    arrange();
    vi.mocked(searchCrossRef).mockResolvedValue(resp(other()) as any);
  });

  it("updateSingleItem changes nothing from another DOI's record", async () => {
    const item = make();
    const out = await updateSingleItem(item);
    expect(item.fields.DOI).toBe(doi);
    expect(item.fields.publicationTitle).toBe("Medicina");
    expect(item.fields.volume).toBeUndefined();
    expect(item.saveTx).not.toHaveBeenCalled();
    expect(out[0]).toMatch(/^Not found/);
  });

  it("findMatch reports " + lookup, async () => {
    const m: any = await findMatch(make(), "journalArticle");
    expect(m.lookup).toBe(lookup);
    expect(m.certain).toBe(false);
    expect(m.paper?.doi ?? doi).toBe(doi);
  });
});

describe("META-02 contradiction and certainty", () => {
  it("proposes a certain DOI when title, authors and year agree", async () => {
    vi.mocked(lookupCrossRefDOI).mockResolvedValue(resp(wrong) as any);
    vi.mocked(searchCrossRef).mockResolvedValue(resp(other({ journal: "Medicina", volume: "1", pages: "1-2" })) as any);
    const m: any = await findMatch(make(), "journalArticle");
    expect([m.lookup, m.certain, m.paper.doi]).toEqual(["contradiction", true, "10.9999/b.264"]);
    const item = make();
    await updateSingleItem(item);
    expect(item.fields.DOI).toBe("10.9999/b.264");
  });

  it("is not certain when the found record is in another journal", async () => {
    vi.mocked(lookupCrossRefDOI).mockResolvedValue(resp(wrong) as any);
    vi.mocked(searchCrossRef).mockResolvedValue(resp(other()) as any);
    const m: any = await findMatch(make(), "journalArticle");
    expect([m.lookup, m.certain]).toEqual(["contradiction", false]);
    const item = make();
    await updateSingleItem(item);
    expect(item.fields.DOI).toBe(doi);
  });

  it("only proposes it when the year disagrees", async () => {
    vi.mocked(lookupCrossRefDOI).mockResolvedValue(resp(wrong) as any);
    vi.mocked(searchCrossRef).mockResolvedValue(resp(other({ year: 2015 })) as any);
    const m: any = await findMatch(make(), "journalArticle");
    expect([m.lookup, m.certain]).toEqual(["contradiction", false]);
    const item = make();
    const out = await updateSingleItem(item);
    expect(item.fields.DOI).toBe(doi);
    expect(item.saveTx).not.toHaveBeenCalled();
    expect(out.join(" ")).toContain("10.9999/b.264");
    expect(out[0]).toMatch(/^⚠/);
  });

  it("is not a contradiction when only the title differs", async () => {
    vi.mocked(lookupCrossRefDOI).mockResolvedValue(resp(rec({ title: "Erratum: " + title, doi, year: 2020, authors: [au("Pop", "Ion")] })) as any);
    vi.mocked(searchCrossRef).mockResolvedValue(resp(other()) as any);
    const m: any = await findMatch(make(), "journalArticle");
    expect(m.lookup).toBe("ok");
    expect(m.paper).toBeNull();
    const item = make();
    await updateSingleItem(item);
    expect(item.fields.DOI).toBe(doi);
  });

  it("marks a verified DOI match certain, but not with another year inside a full date", async () => {
    vi.mocked(lookupCrossRefDOI).mockResolvedValue(resp(rec({ title, doi, year: 2020, volume: "1", pages: "1-2" })) as any);
    expect(await findMatch(make(), "journalArticle")).toMatchObject({ lookup: "ok", certain: true, matchedBy: "doi" });
    expect(await findMatch(make(undefined, "2016-02-01"), "journalArticle")).toMatchObject({ certain: false });
  });

  it("marks a title-only match without author and year agreement uncertain", async () => {
    vi.mocked(searchCrossRef).mockResolvedValue(resp(other()) as any);
    const item = createItem("journalArticle", { title });
    expect(await findMatch(item, "journalArticle")).toMatchObject({ lookup: "ok", certain: false, matchedBy: "title" });
  });

  it("findAndMergeUpdates ignores same-title works with another DOI or other authors", async () => {
    vi.mocked(orchestrateSearch).mockResolvedValue({ papers: [other(), other({ doi: undefined, authors: [au("Else", "X")] })] } as any);
    const out = await findAndMergeUpdates(rec({ title, doi, year: 2020, authors: [au("Pop", "Ion")] }) as any);
    expect(out.diffs).toEqual([]);
  });
});

describe("META-02 applying diffs", () => {
  it("never swaps the DOI an item already has", () => {
    const item = make();
    applyAutoUpdates(item, { diffs: [{ field: "doi", oldValue: "", newValue: "10.9999/b.264", source: "x", isNew: true } as any], mergedPaper: rec({}) } as any, "silent");
    expect(item.fields.DOI).toBe(doi);
  });

  it("finds a record by DOI when Zotero words a 404 as a status code", async () => {
    const real = await vi.importActual<any>("../src/modules/api/crossref");
    const http = vi.fn().mockRejectedValue(new Error("HTTP GET x failed with status code 404"));
    (globalThis as any).Zotero.HTTP = { request: http };
    (globalThis as any).Zotero.log = () => {};
    await expect(real.lookupCrossRefDOI("10.1234/gone")).resolves.toMatchObject({ results: [] });
  });
});
