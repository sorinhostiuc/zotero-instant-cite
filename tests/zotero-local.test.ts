import { describe, expect, it, vi } from "vitest";
import { addQueryCondition, selectLocalResults } from "../src/modules/api/zotero-local";

describe("addQueryCondition", () => {
  const fakeSearch = () => ({ addCondition: vi.fn() });

  it("matches a DOI query against the DOI field", () => {
    const search = fakeSearch();
    addQueryCondition(search, "https://doi.org/10.3390/medicina62020293");
    expect(search.addCondition).toHaveBeenCalledWith("DOI", "contains", "10.3390/medicina62020293");
  });

  it("matches a PMID query against Extra", () => {
    const search = fakeSearch();
    addQueryCondition(search, "40123456");
    expect(search.addCondition).toHaveBeenCalledWith("extra", "contains", "40123456");
  });

  it("uses quicksearch for keyword queries", () => {
    const search = fakeSearch();
    addQueryCondition(search, "brain injury biomarkers");
    expect(search.addCondition).toHaveBeenCalledWith(
      "quicksearch-titleCreatorYear", "contains", "brain injury biomarkers");
  });

  it("falls back to quicksearch when the field condition is unsupported", () => {
    const search = {
      addCondition: vi.fn((field: string) => {
        if (field === "DOI") throw new Error("Invalid search condition");
      }),
    };
    addQueryCondition(search, "10.3390/medicina62020293");
    expect(search.addCondition).toHaveBeenLastCalledWith(
      "quicksearch-titleCreatorYear", "contains", "10.3390/medicina62020293");
  });
});

describe("selectLocalResults", () => {
  const item = (id: number, title = "Ledger entry " + id) =>
    ({ id: "zotero-local:" + id, title, authors: [], year: 2000, isOpenAccess: false, sources: ["Zotero"], _zoteroItemId: id }) as any;
  const many = Array.from({ length: 130 }, (_, i) => item(i + 1));

  it("never loses a cited match, however many come before it", () => {
    const results = selectLocalResults(many, "ledger", new Set([130, 128]));
    expect(results).toHaveLength(102);
    expect(results.slice(0, 2).map(p => p.id)).toEqual(["zotero-local:128", "zotero-local:130"]);
  });

  it("keeps the most relevant of the others, not the first of the database", () => {
    const results = selectLocalResults([...many, item(131, "Ledger")], "ledger entry 77", undefined, 5);
    expect(results).toHaveLength(5);
    expect(results[0].id).toBe("zotero-local:77");
  });

  it("keeps the copy of a work cited by a co-author", () => {
    const work = { itemId: null, count: 1, lastIndex: 0, title: "Ledger entry 130" };
    const context = { status: "ready", works: [work], itemIds: new Set(), find: (p: any) => p._zoteroItemId === 130 ? work : undefined } as any;
    expect(selectLocalResults(many, "ledger", context)[0].id).toBe("zotero-local:130");
  });
});
