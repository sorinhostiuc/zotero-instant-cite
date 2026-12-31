// RELEVANCE_REPORT=<file> writes the place of the wanted work, and how often a library hit would hide it
import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { rankResults, scoreRelevance } from "../src/modules/utils/relevance";
import { sameTitle } from "../src/modules/utils/doi";
import { sortByProvenance } from "../src/modules/utils/document-priority";
import type { PaperResult } from "../src/modules/api/types";
import { plain, QUERIES, quickSearch, WANTED, WORKS } from "./fixtures/library";

beforeAll(() => { vi.useFakeTimers({ now: new Date("2026-12-30") }); });
afterAll(() => { vi.useRealTimers(); });

const ranked = (query: string) => sortByProvenance(rankResults(WORKS, query));
const placeOf = (query: string, id: string) => ranked(query).findIndex(p => p.id === id) + 1;
/** Words of the query found in the title, among the authors or as the year */
const fit = (w: (typeof WORKS)[number], query: string) => plain(query).split(/\s+/)
  .filter(q => plain([w.title, ...w.authors.map(a => a.name), w.year].join(" ")).split(/[^a-z0-9-]+/).includes(q)).length;
/** Is a work that has fewer of the words placed before the wanted one? */
const poorerAhead = (query: string, wanted: (typeof WORKS)[number]) => {
  const list = ranked(query);
  return list.slice(0, list.findIndex(p => p.id === wanted.id)).some(p => fit(p, query) < fit(wanted, query));
};

it.runIf(process.env.RELEVANCE_REPORT)("report", () => {
  const lines = [`works ${WORKS.length}, wanted ${WANTED.length}`, "query | first | in the first 5 | mean of 1/place | worst | searches with a poorer match ahead"];
  for (const [name, ask] of Object.entries(QUERIES)) {
    const places = WANTED.map(w => placeOf(ask(w), w.id));
    const share = (n: number) => (100 * places.filter(p => p <= n).length / places.length).toFixed(0) + "%";
    lines.push([name, share(1), share(5), (places.reduce((s, p) => s + 1 / p, 0) / places.length).toFixed(3), Math.max(...places),
      WANTED.filter(w => poorerAhead(ask(w), w)).length].join(" | "));
  }
  const limits = [35, 40, 45, 50, 60, 70];
  for (const held of [false, true]) {
    lines.push("", `wanted work ${held ? "IN" : "NOT in"} the library: searches with library hits, and kept offline when the best score reaches a limit or a hit has the whole title`);
    lines.push("query | hits | " + limits.join(" | ") + " | whole title");
    const total = limits.map(() => 0);
    for (const [name, ask] of Object.entries(QUERIES)) {
      const found = WANTED.map(w => ({ query: ask(w), hits: quickSearch(WORKS.filter(x => held || x !== w), ask(w)) })).filter(f => f.hits.length);
      const best = found.map(({ query, hits }) => Math.max(...hits.map(p => scoreRelevance({ ...p, sources: [], citationCount: 0 }, query))));
      const kept = limits.map(l => best.filter(b => b >= l).length);
      kept.forEach((k, i) => { total[i] += k; });
      lines.push([name, found.length, ...kept, found.filter(f => f.hits.some(p => sameTitle(p.title, f.query))).length].join(" | "));
    }
    lines.push("all | | " + total.join(" | "));
  }
  writeFileSync(process.env.RELEVANCE_REPORT!, lines.join("\n") + "\n");
}, 60_000);

it("finds the work by its whole title", () => {
  for (const w of WANTED) expect(placeOf(w.title, w.id), w.title).toBe(1);
});

it("finds the work by author and year, whatever else is cited more", () => {
  for (const name of ["author + year", "author + year + word"]) {
    for (const w of WANTED) expect(poorerAhead(QUERIES[name](w), w), QUERIES[name](w)).toBe(false);
  }
});

describe("a preprint and its article", () => {
  const people = [{ name: "Min Lee", lastName: "Lee", firstName: "Min" }];
  const of = (id: string, more: Partial<PaperResult> = {}): PaperResult =>
    ({ id, title: "Estimating time since death", authors: people, year: 2022, isOpenAccess: false, sources: ["CrossRef"], ...more });
  const article = of("article", { journal: "Injury", citationCount: 900, doi: "10.1016/a.1" });
  const between = of("between", { title: "Estimating time since death in water", citationCount: 90 });
  const order = (...papers: PaperResult[]) => rankResults(papers, "estimating time death").map(p => p.id);

  it("stand next to each other", () => {
    expect(order(of("preprint", { itemType: "preprint" }), between, article)).toEqual(["article", "preprint", "between"]);
    expect(order(of("preprint", { title: "Estimating Time Since Death (Preprint)", doi: "10.2196/preprints.1" }), between, article)).toEqual(["article", "preprint", "between"]);
  });
  it("of other people are left where they are", () => {
    expect(order(of("preprint", { itemType: "preprint", authors: [{ name: "Karl Weber", lastName: "Weber" }] }), between, article)).toEqual(["article", "between", "preprint"]);
  });
});
