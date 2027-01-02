import { beforeEach, describe, expect, it } from "vitest";
import { findExisting } from "../src/modules/zotero-bridge";

let items: any[];
const saved = (id: number, title: string, url: string, itemType = "webpage") => ({
  id, itemType, itemTypeID: itemType, isNote: () => false, isAttachment: () => false, isRegularItem: () => true,
  getField: (f: string) => (({ title, url }) as any)[f] ?? "", getCreators: () => [],
});
const page = (title: string, url: string): any =>
  ({ id: "web:" + url, title, url, authors: [], year: 0, sources: ["Web"], itemType: "webpage", zoteroJSON: { itemType: "webpage", title, url } });

beforeEach(() => {
  class Search {
    libraryID = 1; conditions: string[][] = [];
    addCondition(...c: string[]) { this.conditions.push(c); }
    async search() {
      const [name, op, value] = this.conditions[0];
      return items.filter(i => op === "is" ? i.getField(name) === value : i.getField(name).includes(value)).map(i => i.id);
    }
  }
  (globalThis as any).Zotero = {
    log: () => {}, Search, Libraries: { userLibraryID: 1 }, ItemTypes: { getName: (t: string) => t }, CreatorTypes: { getID: () => 1 },
    Items: { get: (ids: number[]) => items.filter(i => ids.includes(i.id)), getAsync: async (ids: number[]) => items.filter(i => ids.includes(i.id)) },
  };
});

describe("a page already in the library", () => {
  it("is found by its address, under another title too", async () => {
    items = [saved(1, "Dementia (old title)", "http://who.int/dementia/")];
    expect((await findExisting(page("Dementia fact sheet", "https://www.who.int/dementia?utm_source=x")))?.id).toBe(1);
  });
  it("is not another page with the same title", async () => {
    items = [saved(1, "Principles of informed consent", "https://a.org/consent")];
    expect(await findExisting(page("Principles of informed consent", "https://b.org/consent"))).toBeNull();
  });
  it("is not a page further down the same address", async () => {
    items = [saved(1, "Consent in practice", "https://a.org/consent/annex")];
    expect(await findExisting(page("Consent", "https://a.org/consent"))).toBeNull();
  });
});
