import { beforeAll, describe, expect, it } from "vitest";
import type { CitedWork, DocumentContext } from "../src/modules/contracts";
import { exactMatcher, sortByProvenance } from "../src/modules/utils/document-priority";
import type { PaperResult } from "../src/modules/api/types";

const paper = (id: string, zoteroItemId?: number): PaperResult => ({
  id,
  title: id,
  authors: [],
  year: 2024,
  isOpenAccess: false,
  sources: ["Zotero"],
  ...(zoteroItemId ? { _zoteroItemId: zoteroItemId } : {}),
} as PaperResult);

const external = (id: string, source = "CrossRef"): PaperResult => ({
  id,
  title: id,
  authors: [],
  year: 2024,
  isOpenAccess: false,
  sources: [source],
} as PaperResult);

beforeAll(() => { (globalThis as any).Zotero ??= { Utilities: {} }; });

describe("document priority", () => {
  it("keeps document items first without changing order inside each group", () => {
    const sorted = sortByProvenance(
      [paper("a", 1), paper("b", 2), paper("c", 3), paper("d", 4)],
      new Set([3, 1]),
    );

    expect(sorted.map(p => p.id)).toEqual(["a", "c", "b", "d"]);
  });

  it("orders document, then library, then internet", () => {
    const sorted = sortByProvenance(
      [external("web1"), paper("lib", 2), external("web2"), paper("doc", 1)],
      new Set([1]),
    );

    expect(sorted.map(p => p.id)).toEqual(["doc", "lib", "web1", "web2"]);
  });

  it("puts library results above internet results even with no document", () => {
    const sorted = sortByProvenance([external("web"), paper("lib", 7)]);
    expect(sorted.map(p => p.id)).toEqual(["lib", "web"]);
  });

  it("treats a result merged with a local record as a library result", () => {
    const merged = { ...external("merged"), sources: ["CrossRef", "Zotero"] } as PaperResult;
    const sorted = sortByProvenance([external("web"), merged]);
    expect(sorted.map(p => p.id)).toEqual(["merged", "web"]);
  });

  it("preserves relevance order inside a tier", () => {
    const sorted = sortByProvenance([external("first"), external("second"), external("third")]);
    expect(sorted.map(p => p.id)).toEqual(["first", "second", "third"]);
  });

  describe("with the context of the document", () => {
    const scored = (id: number, relevanceScore: number, year = 2024) => ({ ...paper("p" + id, id), relevanceScore, year });
    const context = (works: Array<[id: number, count: number, lastIndex: number]>): DocumentContext => {
      const list = works.map(([itemId, count, lastIndex]) => ({ itemId, count, lastIndex, title: "" } as CitedWork));
      return {
        status: "ready", works: list, itemIds: new Set(list.map(w => w.itemId!)),
        find: p => list.find(w => w.itemId === (p as any)._zoteroItemId),
      };
    };
    const order = (papers: PaperResult[], c: DocumentContext, exact?: (p: PaperResult) => boolean) =>
      sortByProvenance(papers, c, exact).map(p => p.id);

    it("keeps the identifier searched for above a cited work", () => {
      const papers = [scored(1, 90), { ...scored(2, 40), doi: "10.5555/x" }, external("web")];
      expect(order(papers, context([[1, 5, 9]]), exactMatcher("https://doi.org/10.5555/X"))).toEqual(["p2", "p1", "web"]);
    });

    it("puts relevance first, then recent and frequent use", () => {
      const papers = [scored(1, 100), scored(2, 60), scored(3, 59), scored(4, 58)];
      expect(order(papers, context([[1, 1, 0], [2, 1, 1], [3, 1, 9], [4, 1, 5]]))).toEqual(["p1", "p3", "p4", "p2"]);
      expect(order(papers, context([[2, 1, 6], [3, 4, 5]]))).toEqual(["p3", "p2", "p1", "p4"]);
    });

    it("leaves a list sorted by year as it is", () => {
      const papers = [scored(1, 50, 2025), scored(2, 58, 2020)];
      expect(order(papers, context([[1, 1, 0], [2, 9, 9]]))).toEqual(["p1", "p2"]);
    });
  });

  it("knows which results carry the identifier searched for", () => {
    const is = (query: string, p: Partial<PaperResult>) => exactMatcher(query)?.({ ...external("x"), ...p });
    expect(is("10.5555/abc", { doi: "https://doi.org/10.5555/ABC" })).toBe(true);
    expect(is("10.5555/abc", { doi: "10.5555/abcd" })).toBe(false);
    expect(is("PMID: 123456", { pmid: "123456" })).toBe(true);
    expect(is("https://pubmed.ncbi.nlm.nih.gov/123456/", { pmid: "123456" })).toBe(true);
    expect(is("978-0-306-40615-7", { isbn: "0306406152", itemType: "book" })).toBe(true);
    expect(is("978-0-306-40615-7", { isbn: "0306406152", itemType: "bookSection" })).toBe(false);
    expect(exactMatcher("brain injury")).toBeUndefined();
  });
});
