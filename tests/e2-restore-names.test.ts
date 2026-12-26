import { describe, expect, it } from "vitest";
import { planCreatorFixes } from "../src/modules/creator-fixer";
import { createItem, installZotero } from "./meta-helpers";

describe("Restore Authors reads names given as one string", () => {
  it.each([
    ["Fyodor Dostoevsky", { firstName: "Fyodor", lastName: "Dostoevsky", fieldMode: 0 }],
    ["Dostoevsky, Fyodor", { firstName: "Fyodor", lastName: "Dostoevsky", fieldMode: 0 }],
    ["World Health Organization", { firstName: "", lastName: "World Health Organization", fieldMode: 1 }],
  ])("%s", (name, expected) => {
    installZotero([]);
    const title = "Crime and punishment in translation";
    const record: any = { title, authors: [{ name }], year: 2003, isbn: "9780140449136", sources: ["OpenLibrary"] };
    const changes = planCreatorFixes(createItem("book", { title, ISBN: "9780140449136" }, []), record);
    expect(changes.flatMap(c => c.creatorEdits ?? []).map(e => e.creator)).toEqual([{ ...expected, creatorType: "author" }]);
  });
});
