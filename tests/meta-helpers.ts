import { vi } from "vitest";

export function installZotero(library: any[] = []) {
  (globalThis as any).Zotero = {
    log: vi.fn(),
    ItemTypes: { getName: (id: string) => id, getID: (name: string) => name },
    CreatorTypes: { getID: (n: string) => n, getName: (n: string) => n },
    Libraries: { userLibraryID: 1 },
    Prefs: { get: () => undefined },
    Items: { get: (ids: any) => Array.isArray(ids) ? ids.map(i => library.find(x => x.id === i)) : library.find(x => x.id === ids) },
    Search: class {
      libraryID = 1;
      private conds: Array<[string, string, string]> = [];
      addCondition(f: string, o: string, v: string) { this.conds.push([f, o, v]); }
      async search() {
        return library.filter(it => this.conds.every(([f, o, v]) => {
          const val = String(it.getField(f)).toLowerCase();
          return o === "is" ? val === v.toLowerCase() : val.includes(v.toLowerCase());
        })).map(it => it.id);
      }
    },
    Item: class {
      constructor(itemType: string) { return createItem(itemType, {}, [], 1000 + library.length); }
    },
  };
}

export function createItem(itemType: string, fields: Record<string, string> = {}, creators: any[] = [], id = 1) {
  const saved: Record<string, string> = { ...fields };
  let list = creators.map(c => ({ creatorType: "author", ...c }));
  const item: any = {
    id,
    itemType,
    itemTypeID: itemType,
    getField: (f: string) => saved[f] ?? "",
    setField: (f: string, v: string) => { saved[f] = v; },
    getCreators: () => list.map(c => ({ ...c })),
    setCreator: (i: number, c: any) => { list[i] = { ...c }; },
    setCreators: (cs: any[]) => { list = cs.map(c => ({ ...c })); },
    removeCreator: (i: number) => { list.splice(i, 1); },
    getAttachments: () => [],
    setType: (t: string) => { item.itemTypeID = t; item.itemType = t; },
    saveTx: vi.fn(async () => undefined),
    fields: saved,
    names: () => list.map(c => [c.firstName, c.lastName].filter(Boolean).join(" ")),
  };
  return item;
}

export const resp = (...results: any[]) => ({ source: "mock", results, totalCount: results.length, searchTimeMs: 0 });

export const rec = (o: Record<string, any>) => ({
  id: "m", title: "", authors: [], year: 0, isOpenAccess: false, sources: ["mock"], ...o,
});

export const au = (lastName: string, firstName = "") => ({ name: (lastName + ", " + firstName), lastName, firstName });

/** Disk for the journal of the correction tools. */
export function installFiles(files: Map<string, string>, log: string[] = []) {
  Object.assign((globalThis as any).Zotero, {
    DataDirectory: { dir: "C:\\data" },
    File: {
      createDirectoryIfMissingAsync: vi.fn(async () => undefined),
      putContentsAsync: vi.fn(async (p: string, s: string) => { log.push("journal"); files.set(p, s); }),
      getContentsAsync: vi.fn(async (p: string) => files.get(p)),
    },
    ItemFields: { getID: (n: string) => ["key", "version", "id"].includes(n) ? false : 1 },
  });
}
