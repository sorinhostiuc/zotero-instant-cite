import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/modules/api/crossref", () => ({ lookupCrossRefDOI: vi.fn(), searchCrossRef: vi.fn() }));
vi.mock("../src/modules/api/europepmc", () => ({ searchEuropePMC: vi.fn() }));
vi.mock("../src/modules/search-orchestrator", () => ({ orchestrateSearch: vi.fn() }));
vi.mock("../src/modules/preferences", () => ({ getDisabledSources: () => [] }));

import { lookupCrossRefDOI } from "../src/modules/api/crossref";
import { updateSingleItem } from "../src/modules/item-updater";
import { applyAutoUpdates } from "../src/modules/auto-updater";
import { au, createItem, installZotero, rec, resp } from "./meta-helpers";

const title = "Informed consent in emergency surgery";

async function update(creators: any[], authors: any[]) {
  vi.mocked(lookupCrossRefDOI).mockResolvedValue(resp(rec({ title, doi: "10.1234/a.1", authors })) as any);
  const item = createItem("journalArticle", { title, DOI: "10.1234/a.1" }, creators);
  await updateSingleItem(item);
  return item;
}

function auto(creators: any[], authors: any[]) {
  const item = createItem("journalArticle", { title }, creators);
  applyAutoUpdates(item, {
    diffs: [{ field: "authors", oldValue: "", newValue: "", isNew: false }],
    legislativeMatch: null, legislativeFields: null, mergedPaper: { authors } as any,
  }, "silent");
  return item;
}

describe.each([["updateSingleItem", update], ["applyAutoUpdates", async (c: any[], a: any[]) => auto(c, a)]])(
  "META-08 authors, %s", (_name, run) => {
    beforeEach(() => installZotero());

    it("does not duplicate an author who differs only by diacritics", async () => {
      const item = await run([{ firstName: "Ion", lastName: "Ștefănescu" }], [au("Stefanescu", "Ion"), au("Popa", "Ana")]);
      expect(item.names()).toEqual(["Ion Ștefănescu", "Ana Popa"]);
    });

    it("inserts a missing author at its place and keeps editors", async () => {
      const item = await run(
        [{ firstName: "Ion", lastName: "Pop" }, { firstName: "Dan", lastName: "Ene" }, { firstName: "Eva", lastName: "Red", creatorType: "editor" }],
        [au("Pop", "I"), au("Dinu", "Mia"), au("Ene", "D")]);
      expect(item.names()).toEqual(["Ion Pop", "Mia Dinu", "Dan Ene", "Eva Red"]);
      expect(item.getCreators()[3].creatorType).toBe("editor");
    });

    it("keeps two people with one surname and other initials apart", async () => {
      const item = await run([{ firstName: "A.", lastName: "Popescu" }], [au("Popescu", "A"), au("Popescu", "B")]);
      expect(item.names()).toEqual(["A. Popescu", "B Popescu"]);
    });

    it("does not add a second copy of authors it cannot match", async () => {
      const item = await run([{ firstName: "伟", lastName: "王" }], [au("Wang", "Wei"), au("Popa", "Ana")]);
      expect(item.names()).toEqual(["伟 王"]);
    });
  });
