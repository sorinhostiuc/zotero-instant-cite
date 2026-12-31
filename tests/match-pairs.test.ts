// MATCH_REPORT=<file> writes the counts of wrong joins and of duplicates left
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { deduplicateResults } from "../src/modules/utils/deduplicator";
import { isExactMatch } from "../src/modules/utils/match";
import { GROUPS, PAIRS, record } from "./fixtures/match-pairs";

/** Cards made of a pair, whichever record comes first; the library is always asked first */
const cardsOf = ([, , a, b]: (typeof PAIRS)[number]) => [[a, b], [b, a]].map(list => deduplicateResults(list.map(p => ({ ...p }))));

it.runIf(process.env.MATCH_REPORT)("report", () => {
  const of = (label: string) => PAIRS.filter(p => p[1] === label);
  const joined = (p: (typeof PAIRS)[number]) => cardsOf(p).some(cards => cards.length === 1);
  const silent = (p: (typeof PAIRS)[number]) => cardsOf(p).some(cards => cards.length === 1 && !cards[0].conflicting);
  const lines = [
    `pairs ${PAIRS.length}: same ${of("same").length}, different ${of("different").length}, doubt ${of("doubt").length}`,
    `WRONG joins ${of("different").filter(joined).length} (unmarked ${of("different").filter(silent).length})`,
    ...of("different").filter(joined).map(p => `   ${silent(p) ? "UNMARKED" : "marked  "} ${p[0]}`),
    `DUPLICATES left ${of("same").filter(p => cardsOf(p).some(c => c.length > 1)).length}`,
    ...of("same").filter(p => cardsOf(p).some(c => c.length > 1)).map(p => `   ${p[0]}`),
    `DOUBT joined without a mark ${of("doubt").filter(silent).length}`,
    ...of("doubt").filter(silent).map(p => `   ${p[0]}`),
    "GROUPS", ...GROUPS.map(([note, works, papers]) => `   ${note}: ${deduplicateResults(papers.map(p => ({ ...p }))).length} of ${works}`),
  ];
  writeFileSync(process.env.MATCH_REPORT!, lines.join("\n") + "\n");
});

describe("labelled pairs", () => {
  it("has enough of each kind", () => {
    expect(PAIRS.length).toBeGreaterThanOrEqual(150);
    expect(new Set(PAIRS.map(p => p[0])).size).toBe(PAIRS.length);
  });
});

/** Nothing in the records tells these from two works; a second card is the safe answer */
const LEFT = ["first and last names swapped", "subtitle in the library only, no identifier", "typing mistake in the library",
  "translated title, no identifier in the library", "British and American spelling", "typing mistake, no DOI",
  "book, one ISBN, subtitle on one side"];

describe("deduplication of labelled pairs", () => {
  it.each(PAIRS.filter(p => p[1] === "different"))("%s: two cards", (note, _, a, b) => {
    for (const cards of cardsOf([note, _, a, b])) expect(cards).toHaveLength(2);
  });
  it.each(PAIRS.filter(p => p[1] === "same" && !LEFT.includes(p[0])))("%s: one card, the library's if it has one", (note, _, a, b) => {
    for (const cards of cardsOf([note, _, a, b])) {
      expect(cards).toHaveLength(1);
      const own = [a, b].find(p => p.sources[0] === "Zotero") as any;
      if (own) expect(cards[0]).toMatchObject({ id: own.id, _zoteroItemId: own._zoteroItemId, shownTitle: own.title });
    }
  });
  it.each(GROUPS)("%s", (_, works, papers) => {
    expect(deduplicateResults(papers)).toHaveLength(works);
  });
  it("one DOI on two works is marked, also when a source gives names in one string", () => {
    for (const [, , a, b] of PAIRS.filter(p => p[0].startsWith("one DOI, two works"))) {
      expect(deduplicateResults([a, b])[0].conflicting).toBe(true);
    }
  });
});

describe("isExactMatch", () => {
  const book = (isbn: string, itemType = "book") => record("Zotero", "T", "", 2000, { isbn, itemType });
  it("DOI, PMID, PMCID", () => {
    const paper = { ...record("Zotero", "T", "", 2000, { doi: "https://doi.org/10.1016/J.X.1", pmid: "123456" }), pmcid: "PMC77" };
    expect(isExactMatch(paper, "DOI", "10.1016/j.x.1")).toBe(true);
    expect(isExactMatch(paper, "DOI", "10.1016/j.x.12")).toBe(false);
    expect(isExactMatch(paper, "PMID", "PMID: 123456")).toBe(true);
    expect(isExactMatch(paper, "PMID", "12345")).toBe(false);
    expect(isExactMatch(paper, "PMCID", "PMC77")).toBe(true);
    expect(isExactMatch({ ...paper, pmcid: undefined }, "PMCID", "")).toBe(false);
  });
  it("ISBN in both lengths, one of several, never a chapter", () => {
    expect(isExactMatch(book("978-0-14-044913-6"), "ISBN", "0140449132")).toBe(true);
    expect(isExactMatch(book("9780340972533 978 0 14 044913 6"), "ISBN", "0140449132")).toBe(false);
    expect(isExactMatch(book("978-0-340-97253-3, 978-0-14-044913-6"), "ISBN", "9780140449136")).toBe(true);
    expect(isExactMatch(book("978 0 14 044913 6"), "ISBN", "0-14-044913-2")).toBe(true);
    expect(isExactMatch(book("9780140449136", "bookSection"), "ISBN", "9780140449136")).toBe(false);
    // The nine digits of a 979 number belong to another book under 978
    expect(isExactMatch(book("9790140449135"), "ISBN", "9780140449136")).toBe(false);
  });
});
