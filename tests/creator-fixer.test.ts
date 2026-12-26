import { beforeEach, describe, expect, it, vi } from "vitest";
const doiLookup = vi.hoisted(() => vi.fn());
const isbnLookup = vi.hoisted(() => vi.fn());
const epmc = vi.hoisted(() => vi.fn());
vi.mock("../src/modules/api/crossref", () => ({ lookupCrossRefDOI: doiLookup, searchCrossRef: vi.fn() }));
vi.mock("../src/modules/api/open-library", () => ({ searchOpenLibrary: isbnLookup }));
vi.mock("../src/modules/api/google-books", () => ({ searchGoogleBooks: vi.fn(async () => ({ results: [] })) }));
vi.mock("../src/modules/api/europepmc", () => ({ searchEuropePMC: epmc }));

import { planCreatorFixes, scanCreators, scanMissingAuthors } from "../src/modules/creator-fixer";
import { applyEntries } from "../src/modules/change-journal";
import { chosenEntries, defaultTicks } from "../src/modules/review-dialog";
import { beginOperation } from "../src/modules/lifecycle";
import { au, createItem, installFiles, installZotero, rec, resp } from "./meta-helpers";

const TITLE = "Outcomes of hip fracture surgery in older adults";
let library: any[];
beforeEach(() => {
  library = [];
  installZotero(library);
  installFiles(new Map());
  const Z = (globalThis as any).Zotero;
  Z.Items.getByLibraryAndKey = (_: number, key: string) => library.find(i => i.key === key) || false;
  Z.Search = class { addCondition() {} async search() { return library.map(i => i.id); } };
  doiLookup.mockReset().mockResolvedValue(resp());
  isbnLookup.mockReset().mockResolvedValue(resp());
  epmc.mockReset().mockResolvedValue(resp());
});

function add(creators: any[], fields: Record<string, string> = {}, type = "journalArticle") {
  const item = createItem(type, { title: TITLE, date: "2020", ...fields }, creators, library.length + 1);
  Object.assign(item, { key: "K" + item.id, libraryID: 1, isNote: () => false, isAttachment: () => false });
  library.push(item);
  return item;
}
const person = (firstName: string, lastName: string, more = {}) => ({ firstName, lastName, ...more });
/** The names after applying what is ticked by default, or everything that can be ticked. */
async function apply(item: any, changes: any[], all = false) {
  const plan = { itemId: item.id, key: item.key, libraryID: 1, title: "", changes };
  const ticks = new Set<any>(all ? changes : defaultTicks(plan));
  await applyEntries("x", chosenEntries([plan], ticks), beginOperation());
  return item.names();
}

describe("name check", () => {
  it("does not turn Jian LI into first name LI on its own", async () => {
    const item = add([person("Jian", "LI")]);
    const changes = planCreatorFixes(item);
    expect(changes).toHaveLength(1);
    expect(changes[0].certain).toBe(false);
    expect(await apply(item, changes)).toEqual(["Jian LI"]);
  });

  it("does not propose the swap when the record has the name as written, and is certain when it has it swapped", async () => {
    const jian = rec({ title: TITLE, authors: [au("Li", "Jian")], year: 2020 });
    expect(planCreatorFixes(add([person("Jian", "LI")]), jian)).toEqual([]);
    const swapped = add([person("Smith", "JA")]);
    expect(await apply(swapped, planCreatorFixes(swapped, rec({ title: TITLE, authors: [au("Smith", "J. A.")], year: 2020 })))).toEqual(["JA Smith"]);
  });

  it.each([["World Health", "Organization", true], ["Court of Appeals of", "Minnesota", true], ["Julian", "Betancourt", false], ["Guillaume de", "L'Hospital", false]])(
    "%s %s as an institution: automatic %s", (first, last, sure) => {
      expect(planCreatorFixes(add([person(first, last)])).some(c => c.certain)).toBe(sure);
    });

  it("a part of the court's name is uncertain and the role is kept", async () => {
    const exact = add([person("Supreme", "Court", { creatorType: "contributor" })], { court: "Supreme Court" }, "case");
    const changes = planCreatorFixes(exact);
    expect(changes[0].certain).toBe(true);
    await apply(exact, changes);
    expect(exact.getCreators()[0]).toMatchObject({ lastName: "Supreme Court", fieldMode: 1, creatorType: "contributor" });
    expect(planCreatorFixes(add([person("Marie", "Court")], { court: "Marie Court Tribunal" }, "case"))[0].certain).toBe(false);
  });
});

describe("missing authors", () => {
  const three = [au("Ionescu", "Ana"), au("Popa", "Dan"), au("Radu", "Eva")];

  it("puts a missing author in place and keeps the user's spelling and the editor", async () => {
    const item = add([person("Ed", "Itor", { creatorType: "editor" }), person("A", "Ionescu"), person("E.", "Radu")], { DOI: "10.1/a" });
    doiLookup.mockResolvedValue(resp(rec({ title: TITLE, authors: three, year: 2020, doi: "10.1/a" })));
    const { plans } = await scanCreators(true, beginOperation());
    expect(item.saveTx).not.toHaveBeenCalled();
    expect(await apply(item, plans[0].changes)).toEqual(["Ed Itor", "A Ionescu", "Dan Popa", "E. Radu"]);
  });

  it("ignores the record of another work", async () => {
    add([person("A", "Ionescu")], { DOI: "10.1/a" });
    doiLookup.mockResolvedValue(resp(rec({ title: "Zebrafish models of cardiac regeneration", authors: three, year: 2020 })));
    expect((await scanCreators(true, beginOperation())).plans).toEqual([]);
    expect((await scanMissingAuthors(beginOperation())).plans).toEqual([]);
  });

  it("restores an empty list by the item's own DOI, removing 'et al.'", async () => {
    const item = add([person("", "et al.")], { DOI: "10.1/a" });
    doiLookup.mockResolvedValue(resp(rec({ title: TITLE, authors: three, year: 2020 })));
    const { plans } = await scanMissingAuthors(beginOperation());
    expect(await apply(item, plans[0].changes)).toEqual(["Ana Ionescu", "Dan Popa", "Eva Radu"]);
  });

  it("replaces a list that does not fit only when ticked, keeping the translator", async () => {
    const item = add([person("Vlad", "Necunoscut"), person("T", "Trad", { creatorType: "translator" })], { DOI: "10.1/a" });
    doiLookup.mockResolvedValue(resp(rec({ title: TITLE, authors: three, year: 2020 })));
    const { plans } = await scanMissingAuthors(beginOperation());
    expect(await apply(item, plans[0].changes)).toEqual(["Vlad Necunoscut", "T Trad"]);
    expect(await apply(item, plans[0].changes, true)).toEqual(["Ana Ionescu", "Dan Popa", "Eva Radu", "T Trad"]);
  });

  it("a record found by a search and not by the item's identifier is uncertain", async () => {
    add([], { ISBN: "9780306406157" }, "book");
    isbnLookup.mockResolvedValue(resp(rec({ title: TITLE, authors: three, year: 2020, isbn: "9781111111113" })));
    expect((await scanMissingAuthors(beginOperation())).plans[0].changes[0].certain).toBe(false);
    isbnLookup.mockResolvedValue(resp(rec({ title: TITLE, authors: three, year: 2020, isbn: "0-306-40615-2" })));
    expect((await scanMissingAuthors(beginOperation())).plans[0].changes[0].certain).toBe(true);
  });

  it("says how many items got no answer and stops at Cancel", async () => {
    add([], { DOI: "10.1/a" });
    add([], { DOI: "10.1/b" });
    doiLookup.mockRejectedValue(new Error("HTTP 503"));
    expect((await scanMissingAuthors(beginOperation())).intro).toContain("2 item(s) could not be checked");
    const op = beginOperation();
    doiLookup.mockReset().mockImplementation(async () => { op.cancelled = true; return resp(); });
    await expect(scanMissingAuthors(op)).rejects.toThrow("Cancelled");
    expect(doiLookup).toHaveBeenCalledTimes(1);
  });
});
