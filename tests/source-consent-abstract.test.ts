import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearAbstractCache, fetchAbstract, noAbstractMessage } from "../src/modules/api/abstract-fetch";
import { fetchJSON, fetchXML } from "../src/modules/api/base-client";
import { SourceAccess } from "../src/modules/source-consent";

vi.mock("../src/modules/api/base-client", () => ({ fetchJSON: vi.fn(), fetchXML: vi.fn() }));
vi.mock("../src/modules/preferences", () => ({ getDisabledSources: () => ["LoC"], getOpenAlexApiKey: () => "" }));

const paper = () => ({ id: "p", title: "T", authors: [], doi: "10.1234/abc", pmid: "1", isOpenAccess: false, sources: [] }) as any;
const hosts = () => [...vi.mocked(fetchJSON).mock.calls, ...vi.mocked(fetchXML).mock.calls].map(c => new URL(c[0]).hostname).sort();

beforeEach(() => {
  vi.clearAllMocks();
  clearAbstractCache();
  vi.mocked(fetchJSON).mockResolvedValue({});
  vi.mocked(fetchXML).mockResolvedValue({ querySelectorAll: () => [] } as any);
});

describe("abstract fetching and the source selection", () => {
  it("leaves out switched-off sources without asking while another can answer", async () => {
    const ask = vi.fn(() => true);
    const access = new SourceAccess(["PubMed", "CrossRef"], ask);
    await fetchAbstract(paper(), access);
    expect(ask).not.toHaveBeenCalled();
    expect(hosts()).toEqual(["api.openalex.org", "www.ebi.ac.uk"]);
    expect(noAbstractMessage(paper(), access)).toBe("No abstract found in the selected sources (switched off: PubMed, CrossRef).");
  });

  it("asks one question when every usable source is off, and contacts nobody after a no", async () => {
    const ask = vi.fn(() => false);
    const access = new SourceAccess(["PubMed", "OpenAlex", "EuropePMC", "CrossRef"], ask);
    await fetchAbstract(paper(), access);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(hosts()).toEqual([]);
    expect(noAbstractMessage(paper(), access))
      .toBe("No abstract fetched: PubMed, OpenAlex, EuropePMC, CrossRef are switched off and you did not allow it.");
  });

  it("uses them for this fetch after a yes", async () => {
    await fetchAbstract(paper(), new SourceAccess(["PubMed", "OpenAlex", "EuropePMC", "CrossRef"], () => true));
    expect(hosts()).toHaveLength(5);
  });

  it("asks nothing with the default selection", async () => {
    const ask = vi.fn(() => true);
    await fetchAbstract(paper(), new SourceAccess(undefined, ask));
    expect(ask).not.toHaveBeenCalled();
    expect(hosts()).toHaveLength(5);
  });
});
