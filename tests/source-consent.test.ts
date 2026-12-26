import { beforeEach, describe, expect, it, vi } from "vitest";
import { orchestrateSearch } from "../src/modules/search-orchestrator";
import { describeOutcome } from "../src/modules/utils/outcome";
import { searchPubMed } from "../src/modules/api/pubmed";
import { lookupCrossRefDOI, lookupCrossRefPII, searchCrossRef } from "../src/modules/api/crossref";
import { searchOpenLibrary } from "../src/modules/api/open-library";
import { lookupOpenAlexWork } from "../src/modules/api/openalex";
import { searchEuropePMC } from "../src/modules/api/europepmc";
import { translateWebPage } from "../src/modules/api/web-page";
import { searchZoteroLocal } from "../src/modules/api/zotero-local";

const reply = (source: string, n = 0) => ({
  source, totalCount: n, searchTimeMs: 1,
  results: Array.from({ length: n }, (_, i) => ({ id: source + i, title: source, authors: [], year: 2020, isOpenAccess: false, sources: [source] })),
});

vi.mock("../src/modules/api/pubmed", () => ({ searchPubMed: vi.fn() }));
vi.mock("../src/modules/api/crossref", () => ({ searchCrossRef: vi.fn(), lookupCrossRefDOI: vi.fn(), lookupCrossRefPII: vi.fn() }));
vi.mock("../src/modules/api/open-library", () => ({ searchOpenLibrary: vi.fn() }));
vi.mock("../src/modules/api/openalex", () => ({ searchOpenAlex: vi.fn(), lookupOpenAlexWork: vi.fn() }));
vi.mock("../src/modules/api/europepmc", () => ({ searchEuropePMC: vi.fn() }));
vi.mock("../src/modules/api/web-page", () => ({ translateWebPage: vi.fn() }));
vi.mock("../src/modules/api/zotero-local", () => ({ searchZoteroLocal: vi.fn() }));

const external = [searchPubMed, lookupCrossRefDOI, lookupCrossRefPII, searchCrossRef, searchOpenLibrary, lookupOpenAlexWork, searchEuropePMC, translateWebPage];
const contacted = () => external.filter(f => vi.mocked(f).mock.calls.length > 0).map(f => vi.mocked(f).getMockName());

beforeEach(() => {
  vi.clearAllMocks();
  const set = (f: any, name: string, source: string) => f.mockName(name).mockResolvedValue(reply(source));
  set(searchPubMed, "PubMed", "PubMed");
  set(lookupCrossRefDOI, "CrossRefDOI", "CrossRef");
  set(lookupCrossRefPII, "CrossRefPII", "CrossRef");
  set(searchCrossRef, "CrossRef", "CrossRef");
  set(searchOpenLibrary, "OpenLibrary", "OpenLibrary");
  set(lookupOpenAlexWork, "OpenAlex", "OpenAlex");
  set(searchEuropePMC, "EuropePMC", "EuropePMC");
  set(translateWebPage, "Web", "Web");
  set(searchZoteroLocal, "Zotero", "Zotero");
});

// A link is a page the user named, read whatever is off unless the page is the refused service's own
const pageRead = (query: string) =>
  query.startsWith("http") && !/^https:\/\/(doi\.org|pubmed\.ncbi)/.test(query) ? ["Web"] : [];

const CASES = [
  ["10.1234/abc", "CrossRef", "CrossRefDOI"],
  ["https://doi.org/10.1234/abc", "CrossRef", "CrossRefDOI"],
  ["12345678", "PubMed", "PubMed"],
  ["9780306406157", "OpenLibrary", "OpenLibrary"],
  ["W2741809807", "OpenAlex", "OpenAlex"],
  ["https://example.org/doi/10.1234/abc", "CrossRef", "CrossRefDOI"],
  ["https://pubmed.ncbi.nlm.nih.gov/12345678/", "PubMed", "PubMed"],
  ["https://www.sciencedirect.com/science/article/pii/S0379073820301234", "CrossRef", "CrossRefPII"],
] as const;

describe.each(CASES)("%s with its source switched off", (query, source, call) => {
  it("contacts nobody when consent is refused, and says so", async () => {
    const ask = vi.fn(() => false);
    const result = await orchestrateSearch({ query, sources: ["Zotero"] }, undefined, ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]).toEqual([expect.any(String), [{ source, why: expect.any(String) }]]);
    // A link's own page is still read after a no: the user named it
    expect(contacted()).toEqual(pageRead(query));
    expect(describeOutcome(result)).toBe(`Nothing was looked up: ${source} is switched off and you did not allow it`);
  });

  it("contacts only that source after consent", async () => {
    const result = await orchestrateSearch({ query, sources: ["Zotero"] }, undefined, () => true);
    expect(contacted().filter(n => n !== "Web")).toEqual([call]);
    expect(result.refused).toBeUndefined();
  });

  it("is refused when nobody can be asked", async () => {
    await orchestrateSearch({ query, sources: [] });
    expect(contacted()).toEqual(pageRead(query));
  });
});

describe("a refusal leaves out only what was refused", () => {
  it.each([
    "https://pubmed.ncbi.nlm.nih.gov/44444444/",
    "https://pmc.ncbi.nlm.nih.gov/articles/PMC7654321/",
    "https://www.ncbi.nlm.nih.gov/pubmed/?term=bones",
  ])("does not read %s, a PubMed page, after a no, and asks once", async (query) => {
    const ask = vi.fn(() => false);
    const result = await orchestrateSearch({ query, sources: ["Zotero"] }, undefined, ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(contacted()).toEqual([]);
    expect(describeOutcome(result)).toBe("Nothing was looked up: PubMed is switched off and you did not allow it");
  });

  it("reads a PubMed page once allowed", async () => {
    await orchestrateSearch({ query: "https://pmc.ncbi.nlm.nih.gov/articles/PMC7654321/", sources: ["Zotero"] },
      undefined, () => true);
    expect(translateWebPage).toHaveBeenCalledTimes(1);
  });

  it("searches the sources that are on for a DOI CrossRef may not look up", async () => {
    vi.mocked(searchEuropePMC).mockResolvedValue(reply("EuropePMC", 1));
    const result = await orchestrateSearch({ query: "10.1234/abc", sources: ["EuropePMC"] }, undefined, () => false);
    expect(contacted()).toEqual(["EuropePMC"]);
    expect(result.papers).toHaveLength(1);
    expect(describeOutcome(result)).toBe("CrossRef is switched off and you did not allow it");
  });

  it("reads the page of a link whose DOI may not be looked up", async () => {
    vi.mocked(translateWebPage).mockResolvedValue(reply("Web", 1));
    const result = await orchestrateSearch({ query: "https://example.org/doi/10.1234/abc", sources: ["Zotero"] },
      undefined, () => false);
    expect(translateWebPage).toHaveBeenCalledWith("https://example.org/doi/10.1234/abc", expect.anything());
    const gate = vi.mocked(translateWebPage).mock.calls[0][1]!;
    expect([gate.allows("CrossRef"), gate.allows("PubMed")]).toEqual([false, false]);
    expect(result.papers).toHaveLength(1);
    expect(describeOutcome(result)).toBe("CrossRef is switched off and you did not allow it");
  });
});

describe("source selection", () => {
  it("does not ask when the library already holds the identifier", async () => {
    vi.mocked(searchZoteroLocal).mockResolvedValue(reply("Zotero", 1));
    const ask = vi.fn(() => true);
    const result = await orchestrateSearch({ query: "10.1234/abc", sources: ["Zotero"] }, undefined, ask);
    expect(ask).not.toHaveBeenCalled();
    expect(contacted()).toEqual([]);
    expect(result.papers).toHaveLength(1);
  });

  it("uses the one canonical source that is on and names the one that is off", async () => {
    const ask = vi.fn(() => true);
    const result = await orchestrateSearch({ query: "10.1234/abc", sources: ["PubMed"] }, undefined, ask);
    expect(ask).not.toHaveBeenCalled();
    expect(contacted()).toEqual(["PubMed"]);
    expect(describeOutcome(result)).toBe("DOI not found in PubMed (CrossRef is switched off)");
  });

  it("does not call a source switched off in the message once it was asked with consent", async () => {
    const result = await orchestrateSearch({ query: "10.1234/abc", sources: [] }, undefined, () => true);
    expect(describeOutcome(result)).toBe("DOI not found in CrossRef (PubMed is switched off)");
  });

  it("reports which sources were allowed for this search only", async () => {
    const result = await orchestrateSearch({ query: "12345678", sources: ["Zotero"] }, undefined, () => true);
    expect(result.consented).toEqual(["PubMed"]);
  });

  it("asks nothing for a search already abandoned", async () => {
    const ask = vi.fn(() => true);
    await expect(orchestrateSearch({ query: "12345678", sources: [] }, undefined, ask, () => true)).rejects.toThrow();
    expect(ask).not.toHaveBeenCalled();
    expect(contacted()).toEqual([]);
  });

  it("requests nothing when the search was abandoned while the question was open", async () => {
    let gone = false;
    const ask = () => { gone = true; return true; };
    await expect(orchestrateSearch({ query: "12345678", sources: [] }, undefined, ask, () => gone)).rejects.toThrow();
    expect(contacted()).toEqual([]);
  });

  it("asks nothing with every source on", async () => {
    const ask = vi.fn(() => true);
    await orchestrateSearch({ query: "10.1234/abc" }, undefined, ask);
    expect(ask).not.toHaveBeenCalled();
  });

  it("searches nothing and says so when no source is selected", async () => {
    const result = await orchestrateSearch({ query: "forensic medicine", sources: [] }, undefined, () => true);
    expect(contacted()).toEqual([]);
    expect(searchZoteroLocal).not.toHaveBeenCalled();
    expect(describeOutcome(result)).toBe("No source is selected, nothing was searched");
  });

  it("reads a named web page without CrossRef when CrossRef is off", async () => {
    await orchestrateSearch({ query: "https://example.org/page", sources: ["Zotero"] }, undefined, () => true);
    expect(translateWebPage).toHaveBeenCalledWith("https://example.org/page", expect.anything());
    const gate = vi.mocked(translateWebPage).mock.calls[0][1]!;
    expect([gate.allows("CrossRef"), gate.allows("PubMed")]).toEqual([false, false]);
  });
});
