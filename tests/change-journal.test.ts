import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyEntries, creatorsOf, loadJournal, planFor, planRestore, readValue, resolvePlan, type PlannedChange,
} from "../src/modules/change-journal";
import { beginOperation } from "../src/modules/lifecycle";
import { createItem, installFiles, installZotero } from "./meta-helpers";

const files = new Map<string, string>();
let log: string[];
let library: any[];

function add(id: number, fields: Record<string, string>, creators: any[] = [], libraryID = 1) {
  const item = createItem("journalArticle", { title: "T" + id, ...fields }, creators, id);
  Object.assign(item, { key: "KEY" + id, libraryID });
  item.saveTx = vi.fn(async () => { log.push("save" + id); });
  library.push(item);
  return item;
}
const change = (field: string, old: any, value: any, more: Partial<PlannedChange> = {}): PlannedChange =>
  ({ field, old, new: value, source: "test", certain: true, ...more });
const entries = (...plans: any[]) => plans.map(p => resolvePlan(p, () => true)!).filter(Boolean);

beforeEach(() => {
  files.clear();
  log = [];
  library = [];
  installZotero(library);
  installFiles(files, log);
  (globalThis as any).Zotero.Items.getByLibraryAndKey = (lib: number, key: string) =>
    library.find(i => i.libraryID === lib && i.key === key) || false;
});

describe("applying a preview", () => {
  it("has the original values on disk before the first save", async () => {
    const a = add(1, { volume: "1" });
    const { journal } = await applyEntries("AutoUpdate", entries(planFor(a, [change("volume", "1", "2")])), beginOperation());
    expect(log).toEqual(["journal", "save1", "journal"]);
    expect(a.getField("volume")).toBe("2");
    const saved = JSON.parse(files.get(journal.path)!);
    expect(journal.path).toContain("C:\\data\\instantcite-journal\\");
    expect(saved.entries[0].changes[0]).toMatchObject({ field: "volume", old: "1", new: "2", status: "applied" });
  });

  it("saves nothing when the journal cannot be written", async () => {
    const a = add(1, { volume: "1" });
    (globalThis as any).Zotero.File.putContentsAsync = async () => { throw new Error("disk full"); };
    await expect(applyEntries("x", entries(planFor(a, [change("volume", "1", "2")])), beginOperation())).rejects.toThrow("Nothing was changed");
    expect(a.saveTx).not.toHaveBeenCalled();
    expect(a.getField("volume")).toBe("1");
  });

  it("skips a field that changed since the preview and applies the others", async () => {
    const a = add(1, { volume: "1", issue: "3" });
    const e = entries(planFor(a, [change("volume", "1", "2"), change("issue", "3", "4")]));
    a.setField("volume", "77");
    const { journal } = await applyEntries("x", e, beginOperation());
    expect([a.getField("volume"), a.getField("issue")]).toEqual(["77", "4"]);
    expect(journal.data.entries[0].changes[0].message).toContain("77");
  });

  it("applies an item type change completely or not at all", async () => {
    const a = add(1, { volume: "1" });
    const e = entries(planFor(a, [change("itemType", "journalArticle", "statute"), change("volume", "1", "")], { atomic: true }));
    a.setField("volume", "5");
    await applyEntries("x", e, beginOperation());
    expect(a.itemType).toBe("journalArticle");
    expect(a.saveTx).not.toHaveBeenCalled();
  });

  it("never touches a group library, the Trash or a deleted item", async () => {
    const group = add(1, { volume: "1" }, [], 5);
    const trashed = Object.assign(add(2, { volume: "1" }), { deleted: true });
    const gone = add(3, { volume: "1" });
    const e = entries(...[group, trashed, gone].map(i => planFor(i, [change("volume", "1", "2")])));
    library.pop();
    await applyEntries("x", e, beginOperation());
    for (const i of [group, trashed, gone]) expect(i.saveTx).not.toHaveBeenCalled();
  });

  it("stops at Cancel, also when it comes during a save", async () => {
    const op = beginOperation();
    const a = add(1, { volume: "1" });
    const b = add(2, { volume: "1" });
    a.saveTx = vi.fn(async () => { op.cancelled = true; });
    const out = await applyEntries("x", entries(...[a, b].map(i => planFor(i, [change("volume", "1", "2")]))), op);
    expect(out.cancelled).toBe(true);
    expect(b.saveTx).not.toHaveBeenCalled();
    expect(b.getField("volume")).toBe("1");
  });

  it("refuses what the preview marks as not applicable", () => {
    const a = add(1, { DOI: "10.1/a" });
    expect(entries(planFor(a, [change("DOI", "10.1/a", "10.1/b", { applicable: false })]))).toEqual([]);
  });

  it("combines creator changes that were ticked one by one", async () => {
    const a = add(1, {}, [{ lastName: "Pop", firstName: "I" }, { lastName: "LI", firstName: "Jian" }]);
    const base = creatorsOf(a);
    const ana = { lastName: "Ana", firstName: "M", fieldMode: 0, creatorType: "author" };
    const plan = planFor(a, [
      change("creators", base, [], { creatorEdits: [{ index: 1, insert: true, creator: ana }] }),
      change("creators", base, [], { certain: false, creatorEdits: [{ index: 1, creator: { ...base[1], firstName: "LI", lastName: "Jian" } }] }),
    ]);
    await applyEntries("x", [resolvePlan(plan, c => c.certain)!], beginOperation());
    expect(a.names()).toEqual(["I Pop", "M Ana", "Jian LI"]);
  });

  it("drops the unsaved values when a save fails and goes on with the next item", async () => {
    const a = add(1, { volume: "1" });
    a.saveTx = async () => { throw new Error("locked"); };
    a.reload = vi.fn();
    a.getTags = () => [{ tag: "mine", type: 1 }];
    a._clearFieldChange = vi.fn();
    const b = add(2, { volume: "1" });
    const { journal } = await applyEntries("x", entries(...[a, b].map(i => planFor(i, [change("volume", "1", "2")]))), beginOperation());
    expect(a.reload).toHaveBeenCalledWith(null, true);
    expect(a._clearFieldChange.mock.calls).toEqual([["tags"], ["deleted"]]);
    expect(journal.data.entries[0].error).toContain("locked");
    expect(b.getField("volume")).toBe("2");
  });
});

describe("restore", () => {
  it("gives the original values back and leaves later edits alone", async () => {
    const creators = [{ lastName: "Pop", firstName: "I" }, { lastName: "Ed", firstName: "X", creatorType: "editor" }];
    const a = add(1, { volume: "1", issue: "3" }, creators);
    const before = creatorsOf(a);
    const swapped = before.slice(0, 1);
    const { journal } = await applyEntries("x", entries(planFor(a, [
      change("volume", "1", "2"), change("issue", "3", "4"), change("creators", before, swapped),
    ])), beginOperation());
    expect(a.names()).toEqual(["I Pop"]);
    a.setField("issue", "edited by hand");

    const plans = planRestore(await loadJournal(journal.path));
    expect(plans[0].changes.find(c => c.field === "issue")).toMatchObject({ certain: false, old: "edited by hand", new: "3" });
    await applyEntries("Restore", [resolvePlan(plans[0], c => c.certain)!], beginOperation());
    expect(readValue(a, "volume")).toBe("1");
    expect(creatorsOf(a)).toEqual(before);
    expect(a.getField("issue")).toBe("edited by hand");
  });

  it("restores after a crash, when only the first version of the journal exists", async () => {
    const a = add(1, { volume: "1" });
    const e = entries(planFor(a, [change("volume", "1", "2")]));
    await applyEntries("x", e, beginOperation());
    delete e[0].changes[0].status;
    delete e[0].changes[0].applied;
    files.set("j", JSON.stringify({ format: "instantcite-journal", version: 1, tool: "x", created: "", entries: e }));
    expect(planRestore(await loadJournal("j"))[0].changes[0]).toMatchObject({ old: "2", new: "1", certain: true });
  });

  it("refuses other files and fields that are not item data", async () => {
    const good = { format: "instantcite-journal", version: 1, entries: [{ key: "A", changes: [{ field: "key", old: "A", new: "B" }] }] };
    files.set("a", "{}"); files.set("b", "not json"); files.set("c", JSON.stringify(good));
    for (const p of ["a", "b", "c"]) await expect(loadJournal(p)).rejects.toThrow();
  });
});
