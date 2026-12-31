import { beforeEach, describe, expect, it } from "vitest";
import { isbnForms } from "../src/modules/utils/isbn";
import { searchZoteroLocal } from "../src/modules/api/zotero-local";
import { findExisting } from "../src/modules/zotero-bridge";

const HYPHENS: Record<string, string> = { "9783161484100": "978-3-16-148410-0", "316148410X": "3-16-148410-X" };
const field = (id: number, itemType: string, title: string, ISBN: string) => ({
  id, itemType, itemTypeID: itemType, isNote: () => false, isAttachment: () => false, isRegularItem: () => true,
  getField: (f: string) => (({ title, ISBN }) as any)[f] ?? "", getCreators: () => [],
});
let items: any[];

beforeEach(() => {
  items = [];
  class Search {
    libraryID = 1; conditions: string[][] = [];
    addCondition(...c: string[]) { this.conditions.push(c); }
    async search() {
      const [name, op, value] = this.conditions[0];
      return items.filter(i => op === "is" ? i.getField(name) === value : i.getField(name).includes(value)).map(i => i.id);
    }
  }
  (globalThis as any).Zotero = {
    log: () => {}, Search, Libraries: { userLibraryID: 1, getAll: () => [{ libraryID: 1, libraryType: "user" }] },
    Items: { get: (ids: number[]) => items.filter(i => ids.includes(i.id)), getAsync: async (ids: number[]) => items.filter(i => ids.includes(i.id)), loadDataTypes: async () => {} },
    ItemTypes: { getName: (t: string) => t }, CreatorTypes: { getID: () => 1 },
    Utilities: { Internal: { hyphenateISBN: (n: string) => HYPHENS[n] ?? "" } },
  };
});

describe("an ISBN as Zotero stores it", () => {
  it("has both lengths, bare and hyphenated", () => {
    const all = ["316148410X", "3-16-148410-X", "9783161484100", "978-3-16-148410-0"];
    for (const raw of ["9783161484100", "3-16-148410-X"]) expect(isbnForms(raw).sort()).toEqual([...all].sort());
    expect(isbnForms("not one")).toEqual([]);
    expect(isbnForms("9791090636071")).toEqual(["9791090636071"]);
  });

  it.each(["9783161484100", "316148410X"])("is found in the library by %s", async (query) => {
    items = [field(1, "book", "Handbook", "978-3-16-148410-0"), field(2, "book", "Older entry", "3-16-148410-X"), field(3, "book", "Other", "978-0-306-40615-7")];
    expect((await searchZoteroLocal({ query })).results.map(p => p.title)).toEqual(["Handbook", "Older entry"]);
  });

  it("keeps a book from being added twice, and never stands for its chapter", async () => {
    items = [field(4, "bookSection", "One chapter", "978-3-16-148410-0"), field(1, "book", "Handbook", "0-306-40615-2 978-3-16-148410-0")];
    const paper: any = { title: "HANDBOOK.", isbn: "9783161484100", itemType: "book", authors: [], year: 2020, sources: [] };
    expect((await findExisting(paper))?.id).toBe(1);
    items.pop();
    expect(await findExisting({ ...paper, title: "x" })).toBeNull();
  });

  const online = (title: string, more: object = {}): any =>
    ({ title, isbn: "9783161484100", itemType: "book", authors: [], year: 2015, sources: [], ...more });
  const stored = (id: number, itemType: string, title: string, more: Record<string, string> = {}, ISBN = "978-3-16-148410-0") => {
    const item = field(id, itemType, title, ISBN), get = item.getField;
    return { ...item, getField: (f: string) => more[f] ?? get(f) };
  };

  it("never stands for another work that shares it", async () => {
    items = [stored(1, "conferencePaper", "Bone density of saints")];
    expect(await findExisting(online("Proceedings of Test 2015"))).toBeNull();
    expect(await findExisting(online("Liver weights of sinners", { itemType: "conferencePaper" }))).toBeNull();
    expect((await findExisting(online("Bone density of saints", { itemType: "conferencePaper" })))?.id).toBe(1);
    items = [stored(2, "encyclopediaArticle", "Autopsy")];
    expect(await findExisting(online("Encyclopedia of Tests"))).toBeNull();
  });

  it("never stands for a set, its other volumes or a package under a title that looks alike", async () => {
    const own = (title: string) => { items = [stored(1, "book", title, {}, "978-0-306-40615-7 978-3-16-148410-0")]; };
    own("Handbook of forensic medicine: Toxicology");
    expect(await findExisting(online("Handbook of forensic medicine: Pathology"))).toBeNull();
    expect(await findExisting(online("Handbook of forensic medicine"))).toBeNull();
    own("Handbook of forensic medicine");
    expect(await findExisting(online("Handbook of forensic medicine. Volume 2, Pathology"))).toBeNull();
    own("Principles of biology");
    expect(await findExisting(online("Study guide for Principles of biology"))).toBeNull();
    expect((await findExisting(online("Principles of Biology.")))?.id).toBe(1);
  });

  it("never stands for the work of other people under the same title", async () => {
    const by = (lastName: string) => ({ authors: [{ name: lastName, lastName }] });
    for (const itemType of ["conferencePaper", "bookSection", "book"]) {
      items = [{ ...stored(1, itemType, "Discussion"), getCreators: () => [{ lastName: "Local", firstName: "Ana" }] }];
      expect(await findExisting(online("Discussion", { itemType, ...by("Webber") }))).toBeNull();
      expect((await findExisting(online("Discussion", { itemType, ...by("Local") })))?.id).toBe(1);
    }
  });

  it("never stands for another volume or edition", async () => {
    items = [stored(1, "book", "Handbook of tests. Volume 1, Bones", { volume: "1" })];
    expect(await findExisting(online("Handbook of tests. Volume 2, Organs"))).toBeNull();
    items = [stored(1, "book", "Handbook of tests", { volume: "1" })];
    expect(await findExisting(online("Handbook of tests: a guide"))).toBeNull();
    expect(await findExisting(online("Handbook of tests", { volume: "2" }))).toBeNull();
    expect((await findExisting(online("Handbook of tests", { volume: "Vol. I" })))?.id).toBe(1);
    items = [stored(1, "book", "Handbook of tests", { date: "1990" })];
    expect(await findExisting(online("Handbook of tests", { year: 2020 }))).toBeNull();
    items = [stored(1, "book", "Handbook of tests", { date: "1990" }), stored(2, "book", "Handbook of tests", { date: "2020" })];
    expect(await findExisting(online("Handbook of tests: a guide", { year: 0 }))).toBeNull();
  });
});
