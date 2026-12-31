import { describe, it, expect, vi, beforeEach } from "vitest";
import { fetchJSON } from "../src/modules/api/base-client";
import { lookupDataCiteDoi, parseDataCiteResults } from "../src/modules/api/datacite";
import records from "./fixtures/datacite-response.json";

vi.mock("../src/modules/api/base-client", () => ({ fetchJSON: vi.fn() }));
const fetch = vi.mocked(fetchJSON);
const parse = (name: keyof typeof records) => parseDataCiteResults({ data: [records[name]] })[0];

beforeEach(() => { fetch.mockReset().mockResolvedValue({ data: [] }); });

describe("DataCite records", () => {
  it("maps datasets, software, theses, preprints and conference papers", () => {
    expect(parse("dataset")).toMatchObject({ itemType: "dataset", version: "9.0.0", publisher: "OpenAIRE", doi: "10.5281/zenodo.14582029" });
    expect(parse("software")).toMatchObject({ itemType: "computerProgram", version: "1.1" });
    expect(parse("masterThesis")).toMatchObject({ itemType: "thesis", thesisType: "Master thesis" });
    expect(parse("preprint")).toMatchObject({ itemType: "preprint", statedType: "preprint", year: 2017 });
    expect(parse("conference")).toMatchObject({ itemType: "conferencePaper", volume: "55", pages: "1:1-1:1" });
  });

  it("calls a text of no stated kind a document and leaves the missing out", () => {
    expect(parse("thesisText")).toMatchObject({ itemType: "document", isOpenAccess: false });
    expect(parse("thesisText").journal).toBe("");
    expect(parse("thesisText").authors[0]).toMatchObject({ firstName: "Eleanor", lastName: "Holmes" });
    expect(parse("nothing").itemType).toBe("document");
    expect(parseDataCiteResults({ data: [{ attributes: { doi: "10.1/x", titles: [] } }, {}] })).toEqual([]);
  });

  it("keeps an organisation whole", () => {
    const [p] = parseDataCiteResults({ data: [{ attributes: {
      doi: "10.1/x", titles: [{ title: "T" }], creators: [{ name: "World Health Organization", nameType: "Organizational" }],
    } }] });
    expect(p.authors[0].isCorporate).toBe(true);
  });
});

describe("DataCite requests", () => {
  it("looks a DOI up, and an unregistered one is an empty answer", async () => {
    fetch.mockResolvedValue({ data: records.dataset });
    expect((await lookupDataCiteDoi("doi:10.5281/zenodo.14582029")).results).toHaveLength(1);
    expect(fetch.mock.calls[0][0]).toBe("https://api.datacite.org/dois/10.5281%2Fzenodo.14582029");
    fetch.mockImplementation(async () => { throw new Error("HTTP 404: Not Found"); });
    expect((await lookupDataCiteDoi("10.1000/none")).results).toEqual([]);
    fetch.mockImplementation(async () => { throw new Error("HTTP 503: down"); });
    await expect(lookupDataCiteDoi("10.1000/none")).rejects.toThrow("503");
  });
});
