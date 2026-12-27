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
    Items: { get: (ids: number[]) => items.filter(i => ids.includes(i.id)), getAsync: async (ids: number[]) => items.filter(i => ids.includes(i.id)) },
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
    const paper: any = { title: "Handbook, another title form", isbn: "9783161484100", itemType: "book", authors: [], year: 2020, sources: [] };
    expect((await findExisting(paper))?.id).toBe(1);
    items.pop();
    expect(await findExisting({ ...paper, title: "x" })).toBeNull();
  });
});
