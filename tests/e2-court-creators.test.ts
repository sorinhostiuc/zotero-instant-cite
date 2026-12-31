import { describe, expect, it, vi } from "vitest";

vi.mock("../src/modules/api/base-client", () => ({ fetchJSON: vi.fn() }));

import { fetchJSON } from "../src/modules/api/base-client";
import { searchCourtListener } from "../src/modules/api/courtlistener";
import { searchECHR } from "../src/modules/api/echr";

describe("court databases mark the court as an institution", () => {
  it.each(["Massachusetts Land Court", "Bankruptcy Court, D. Maryland", "First Circuit"])("CourtListener: %s", async (court) => {
    vi.stubGlobal("Zotero", { Prefs: { get: () => "token" } }); // asked only with a token
    vi.mocked(fetchJSON).mockResolvedValue({ count: 1, results: [{ cluster_id: 1, caseName: "A v. B", court }] });
    const [paper] = (await searchCourtListener({ query: "a b" })).results;
    expect(paper.authors).toEqual([{ name: court, isCorporate: true }]);
  });

  it("HUDOC", async () => {
    vi.mocked(fetchJSON).mockResolvedValue({ resultcount: 1, results: [{ columns: { itemid: "1", docname: "A v. B" } }] });
    const [paper] = (await searchECHR({ query: "a b" })).results;
    expect(paper.authors).toEqual([{ name: "European Court of Human Rights", isCorporate: true }]);
  });

  it("HUDOC importance is a rank, not a number of citations", async () => {
    vi.mocked(fetchJSON).mockResolvedValue({ resultcount: 2, results: ["1", "3"].map(importance => ({ columns: { itemid: importance, docname: "A v. B", importance } })) });
    const papers = (await searchECHR({ query: "a b" })).results;
    expect(papers.map(p => [p.citationCount, p.keyCase])).toEqual([[undefined, true], [undefined, false]]);
  });
});
