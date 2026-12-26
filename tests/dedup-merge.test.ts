import { beforeEach, describe, expect, it, vi } from "vitest";
import { collectWarnings } from "../src/modules/dedup-dialog";
import { mergeItems } from "../src/modules/dedup-manager";
import { createItem, installZotero } from "./meta-helpers";

let library: any[];
const TITLE = "Outcomes of hip fracture surgery in older adults";

function add(fields: Record<string, string> = {}, type = "journalArticle", libraryID = 1) {
  const item = createItem(type, { title: TITLE, ...fields }, [{ lastName: "Ionescu", firstName: "Ana" }], library.length + 1);
  const saved = { ...item.fields };
  Object.assign(item, {
    libraryID, getNotes: () => [], getTags: () => [{ tag: "t" + item.id, type: 0 }], getCollections: () => [item.id],
    addTag: vi.fn(), setCollections: vi.fn(),
    reload: vi.fn(async () => { for (const k of Object.keys(item.fields)) delete item.fields[k]; Object.assign(item.fields, saved); }),
  });
  library.push(item);
  return item;
}

beforeEach(() => { library = []; installZotero(library); });

describe("merge", () => {
  it("saves nothing outside Zotero's own transaction", async () => {
    const a = add(), b = add({ volume: "12" });
    const seen: string[] = [];
    (globalThis as any).Zotero.Items.merge = vi.fn(async (m: any) => { seen.push(m.fields.volume); });
    await mergeItems(a, [b]);
    expect(seen).toEqual(["12"]);
    expect(a.saveTx).not.toHaveBeenCalled();
  });

  it("leaves the items as they were when Zotero refuses", async () => {
    const a = add(), b = add({ volume: "12" });
    (globalThis as any).Zotero.Items.merge = vi.fn(async (_m: any, others: any[]) => { others[0].deleted = true; throw new Error("locked"); });
    await expect(mergeItems(a, [b])).rejects.toThrow("locked");
    expect(a.saveTx).not.toHaveBeenCalled();
    expect(a.fields.volume).toBeUndefined();
    expect(b.reload).toHaveBeenCalled();
  });

  it("takes back a trash flag and tags that a reload leaves in memory", async () => {
    const a = add(), b = add();
    a._clearFieldChange = vi.fn(); b._clearFieldChange = vi.fn();
    (globalThis as any).Zotero.Items.merge = vi.fn(async (_m: any, others: any[]) => { others[0].deleted = true; throw new Error("locked"); });
    await expect(mergeItems(a, [b])).rejects.toThrow("locked");
    expect(b._clearFieldChange.mock.calls).toEqual([["tags"], ["deleted"]]);
    expect(a._clearFieldChange.mock.calls).toEqual([["tags"], ["deleted"]]);
  });

  it("adds identifier lines to Extra without touching the lines already there", async () => {
    const mine = "Note one\n\nsame\nsame\nPMID: 5";
    const a = add({ extra: mine }), b = add({ extra: "PMID: 5\nPMCID: PMC7\nfree text", volume: "12" });
    (globalThis as any).Zotero.Items.merge = vi.fn();
    await mergeItems(a, [b]);
    expect(a.fields.extra).toBe(mine + "\nPMCID: PMC7");
    const c = add({ extra: mine }), d = add({ volume: "12" });
    await mergeItems(c, [d]);
    expect(c.fields.extra).toBe(mine);
  });

  it("stops before touching items of different libraries", async () => {
    const a = add(), b = add({ volume: "12" }, "journalArticle", 5);
    const merge = (globalThis as any).Zotero.Items.merge = vi.fn();
    await expect(mergeItems(a, [b])).rejects.toThrow("same library");
    expect(merge).not.toHaveBeenCalled();
    expect(a.fields.volume).toBeUndefined();
  });
});

describe("merge warnings", () => {
  const warn = (...items: any[]) => collectWarnings(items).join("\n");
  it("warns about other libraries, notices, preprints and editions", () => {
    expect(warn(add(), add({}, "journalArticle", 5))).toContain("different libraries");
    expect(warn(add(), add({ title: "Erratum: " + TITLE }))).toContain("separate work");
    expect(warn(add(), add({}, "preprint"))).toContain("preprint");
    expect(warn(add({ DOI: "10.1101/2020.01.01.1" }), add({ DOI: "10.1000/a" }))).toContain("preprint");
    expect(warn(add({ edition: "2" }, "book"), add({ edition: "3" }, "book"))).toContain("different editions");
    expect(warn(add({}, "book"), add({}, "report"))).toContain("different types");
  });
  it("stays quiet for true duplicates", () => {
    expect(warn(add({ DOI: "10.1000/a" }), add({ DOI: "10.1000/A" }))).toBe("");
  });
});
