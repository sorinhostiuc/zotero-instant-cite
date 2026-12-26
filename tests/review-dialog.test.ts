import { beforeEach, describe, expect, it } from "vitest";
import { chosenEntries, defaultTicks, describeChange } from "../src/modules/review-dialog";
import type { ItemPlan, PlannedChange } from "../src/modules/change-journal";
import { installZotero } from "./meta-helpers";

const change = (field: string, more: Partial<PlannedChange> = {}): PlannedChange =>
  ({ field, old: "a", new: "b", source: "CrossRef", certain: true, ...more });
const plan = (changes: PlannedChange[], more: Partial<ItemPlan> = {}): ItemPlan =>
  ({ itemId: 1, key: "K", libraryID: 1, title: "T", changes, ...more });

describe("what the preview ticks", () => {
  beforeEach(() => installZotero());

  it("only certain changes that can be applied", () => {
    const sure = change("volume");
    const p = plan([sure, change("pages", { certain: false }), change("date", { applicable: false })]);
    expect(defaultTicks(p)).toEqual([sure]);
  });

  it("nothing of an all-or-nothing item with an uncertain part", () => {
    expect(defaultTicks(plan([change("itemType"), change("title", { certain: false })], { atomic: true }))).toEqual([]);
  });

  it("applies exactly the ticked changes, never one shown for information", () => {
    const [volume, pages, date] = [change("volume"), change("pages", { certain: false }), change("date", { applicable: false })];
    const entries = chosenEntries([plan([volume, pages, date]), plan([change("issue")])], new Set([pages, date]));
    expect(entries.map(e => e.changes.map(c => c.field))).toEqual([["pages"]]);
  });

  it("shows only the creators that change", () => {
    const c = (lastName: string) => ({ firstName: "", lastName, fieldMode: 1, creatorType: "author" });
    const old = [c("One"), c("Two")];
    expect(describeChange(change("creators", { old, new: [], creatorEdits: [{ index: 1, creator: c("Deux") }] })))
      .toEqual({ label: "Creators", old: "Two", new: "Deux" });
    expect(describeChange(change("tag:DOI repaired", { old: "", new: "1" }))).toEqual({ label: "Tag", old: "", new: "DOI repaired" });
  });
});
