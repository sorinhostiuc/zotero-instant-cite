import { describe, it, expect } from "vitest";
import { deduplicateResults } from "../src/modules/utils/deduplicator";
import type { PaperResult } from "../src/modules/api/types";

const record = (source: string, more: Partial<PaperResult> = {}): PaperResult => ({
  id: source, title: "Informed consent in forensic practice", authors: [{ name: "Pop, Ion" }], year: 2022,
  doi: "10.1000/x", isOpenAccess: false, sources: [source], ...more,
});
const merge = (...records: PaperResult[]) => {
  const cards = deduplicateResults(records);
  expect(cards).toHaveLength(1);
  return cards[0];
};

describe("the type of a merged record", () => {
  it("is never replaced by \"document\"", () => {
    const doc = record("OpenAIRE", { itemType: "document" });
    for (const other of [record("CrossRef", { statedType: "journalArticle" }), record("OpenAlex"),
      record("CrossRef", { itemType: "bookSection" })]) {
      expect(merge(other, doc).itemType).toBe(other.itemType);
      expect(merge(doc, other).itemType).toBe(other.itemType);
    }
    expect(merge(doc, record("OpenAIRE2", { itemType: "document" })).itemType).toBe("document");
  });

  it("stays a journal article that a source declares, whatever a repository copy is called", () => {
    const article = record("CrossRef", { statedType: "journalArticle" });
    for (const itemType of ["conferencePaper", "preprint"]) {
      const copy = record("OpenAIRE", { itemType, statedType: itemType });
      for (const card of [merge(article, copy), merge(copy, article)]) {
        expect(card.itemType).toBeUndefined();
        expect(card.statedType).toBe("journalArticle");
      }
    }
  });

  it("does not keep two cards of one work apart, when authors and year agree", () => {
    const noDoi = record("OpenAIRE", { itemType: "document", doi: undefined });
    expect(merge(record("CrossRef", { statedType: "journalArticle" }), noDoi).itemType).toBeUndefined();
    for (const other of [{ year: 2015 }, { authors: [{ name: "Ionescu, Dan" }] }, { authors: [] }]) {
      expect(deduplicateResults([record("CrossRef"), record("OpenAIRE", { itemType: "document", doi: undefined, ...other })])).toHaveLength(2);
    }
  });

  it("is still taken from the source that knows it", () => {
    expect(merge(record("OpenAlex"), record("OpenAIRE", { itemType: "dataset" })).itemType).toBe("dataset");
  });
});

describe("one DOI on two printings of a statement", () => {
  const place = (source: string, year: number, volume: string, pages: string) =>
    record(source, { year, volume, pages, journal: "Journal of " + source });
  it("is in doubt when year, volume and pages all differ", () => {
    expect(merge(place("EuropePMC", 2009, "107", "403-405"), place("CrossRef", 2014, "18", "363-368")).conflicting).toBe(true);
  });
  it("is one work under another spelling of the journal or an online year", () => {
    for (const other of [place("CrossRef", 2009, "107", "403-5"), place("CrossRef", 2010, "107", "403"), { ...place("CrossRef", 2014, "", "") }]) {
      expect(merge(place("EuropePMC", 2009, "107", "403-405"), other).conflicting).toBeUndefined();
    }
  });
});
