import { beforeEach, describe, expect, it, vi } from "vitest";
import { orchestrateSearch } from "../src/modules/search-orchestrator";
import { describeError, describeOutcome } from "../src/modules/utils/outcome";
import { lookupCrossRefDOI } from "../src/modules/api/crossref";
import { searchPubMed } from "../src/modules/api/pubmed";
import { lookupOpenAlexWork } from "../src/modules/api/openalex";
import { searchOpenLibrary } from "../src/modules/api/open-library";
import { searchZoteroLocal } from "../src/modules/api/zotero-local";

const empty = (source: string) => ({ source, results: [], totalCount: 0, searchTimeMs: 1 });

vi.mock("../src/modules/api/crossref", () => ({ searchCrossRef: vi.fn(), lookupCrossRefDOI: vi.fn(), lookupCrossRefPII: vi.fn() }));
vi.mock("../src/modules/api/pubmed", () => ({ searchPubMed: vi.fn() }));
vi.mock("../src/modules/api/openalex", () => ({ searchOpenAlex: vi.fn(), lookupOpenAlexWork: vi.fn() }));
vi.mock("../src/modules/api/open-library", () => ({ searchOpenLibrary: vi.fn() }));
vi.mock("../src/modules/api/zotero-local", () => ({ searchZoteroLocal: vi.fn(async () => empty("Zotero")) }));

const only = ["Zotero", "CrossRef", "PubMed", "OpenAlex", "OpenLibrary"];
const ask = async (query: string) => describeOutcome(await orchestrateSearch({ query, sources: only }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(lookupCrossRefDOI).mockResolvedValue(empty("CrossRef"));
  vi.mocked(searchPubMed).mockResolvedValue(empty("PubMed"));
  vi.mocked(searchOpenLibrary).mockResolvedValue(empty("OpenLibrary"));
  vi.mocked(lookupOpenAlexWork).mockResolvedValue(empty("OpenAlex"));
});

describe("what an identifier lookup says", () => {
  it("says the identifier is not valid and asks no source", async () => {
    expect(await ask("doi:10.12/x")).toBe("Not a valid DOI, nothing was searched");
    expect(await ask("PMID: 1234567890")).toBe("Not a valid PMID, nothing was searched");
    expect(lookupCrossRefDOI).not.toHaveBeenCalled();
    expect(searchPubMed).not.toHaveBeenCalled();
  });

  it.each([
    ["10.1234/abc", "DOI not found in CrossRef or PubMed"],
    ["12345678", "PMID not found in PubMed"],
    ["9780306406157", "ISBN not found in OpenLibrary or CrossRef"],
    ["W2741809807", "OpenAlex ID not found in OpenAlex"],
  ])("says %s was not found", async (query, message) => {
    expect(await ask(query)).toContain(message);
  });

  it.each([
    ["Request timeout", "timed out"],
    ["HTTP 429: Too Many Requests", "rate limited"],
    ["HTTP 503: Service Unavailable", "server error 503"],
    ["JSON parse failed for x: SyntaxError", "broken reply"],
    ["Network error", "no answer"],
  ])("reports %s as an unavailable service, not as a missing reference", async (error, words) => {
    vi.useFakeTimers();
    vi.mocked(lookupCrossRefDOI).mockRejectedValue(new Error(error));
    const pending = ask("10.1234/abc");
    await vi.runAllTimersAsync();
    const message = await pending;
    vi.useRealTimers();
    expect(message).toContain(`DOI could not be checked, service unavailable (CrossRef: ${words})`);
    expect(message).not.toContain("not found");
  });

  it("takes a 404 as an answer", async () => {
    vi.mocked(lookupOpenAlexWork).mockRejectedValue(new Error("HTTP 404: Not Found"));
    expect(await ask("W2741809807")).toContain("OpenAlex ID not found in OpenAlex");
  });

  it.each([
    ["W2741809807", "OpenAlex ID not found in OpenAlex"],
    ["https://openalex.org/W2741809807", "OpenAlex ID not found in OpenAlex"],
    ["https://pubmed.ncbi.nlm.nih.gov/12345678/", "PMID not found in PubMed"],
    ["https://example.org/doi/10.1234/abc", "DOI not found in CrossRef or PubMed"],
  ])("says the record %s names is absent after a 404", async (query, message) => {
    const gone = new Error("HTTP 404: Not Found");
    vi.mocked(lookupOpenAlexWork).mockRejectedValue(gone);
    vi.mocked(lookupCrossRefDOI).mockRejectedValue(gone);
    expect(await ask(query)).toContain(message);
  });

  it.each([
    ["HTTP GET https://api.openalex.org/works?search=x failed with status code 404", "not found (HTTP 404)"],
    ["HTTP GET https://api.openalex.org/works?search=x failed with status code 400", "request failed (HTTP 400)"],
    ["HTTP GET https://hudoc.echr.coe.int/app/query/results?query=a...", "request failed"],
  ])("words %s for the screen", (error, words) => {
    expect(describeError(error)).toBe(words);
  });

  it("leaves a keyword search alone", async () => {
    expect(await ask("forensic medicine")).toBeNull();
  });
});

describe("free search with every online source off", () => {
  it("says why nothing was found", async () => {
    vi.mocked(searchZoteroLocal).mockResolvedValue({ source: "Zotero", results: [], totalCount: 0, searchTimeMs: 1 });
    const result = await orchestrateSearch({ query: "forensic medicine", sources: ["Zotero"] });
    expect(describeOutcome(result)).toBe("Nothing found in My Library; every online source is switched off");
  });
});
