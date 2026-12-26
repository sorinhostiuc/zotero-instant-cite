import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/modules/api/base-client", () => ({ fetchJSON: vi.fn() }));
vi.mock("../src/modules/api/europepmc", () => ({ searchEuropePMC: vi.fn() }));
vi.mock("../src/modules/search-orchestrator", () => ({ orchestrateSearch: vi.fn() }));
vi.mock("../src/modules/preferences", () => ({ getDisabledSources: () => [] }));

import { fetchJSON } from "../src/modules/api/base-client";
import { lookupCrossRefDOI } from "../src/modules/api/crossref";
import { updateSingleItem } from "../src/modules/item-updater";
import { applyAutoUpdates } from "../src/modules/auto-updater";
import { createItem, installZotero } from "./meta-helpers";

const title = "Informed consent in emergency surgery";
const message = {
  DOI: "10.1234/a.1", title: [title], type: "journal-article",
  author: [{ family: "Pop", given: "Ion" }],
  published: { "date-parts": [[2020, 11, 28]] },
  "published-online": { "date-parts": [[2020, 11, 28]] },
  "published-print": { "date-parts": [[2021, 3]] },
  issued: { "date-parts": [[2020, 11, 28]] },
};
const item = (date: string) => createItem("journalArticle", { title, DOI: "10.1234/a.1", date }, [{ firstName: "Ion", lastName: "Pop" }]);

describe("META-03 years", () => {
  beforeEach(() => {
    installZotero();
    vi.mocked(fetchJSON).mockResolvedValue({ message });
  });

  it("prefers the print year and lists the others", async () => {
    const [paper] = (await lookupCrossRefDOI("10.1234/a.1")).results;
    expect(paper.year).toBe(2021);
    expect(paper.altYears).toEqual([2020]);
  });

  it.each(["2021-03-15", "2020-11-28", "2020"])("leaves %s alone", async date => {
    const i = item(date);
    await updateSingleItem(i);
    expect(i.fields.date).toBe(date);
  });

  it("does not rewrite the year inside a full date", async () => {
    const i = item("2018-03-15");
    const out = await updateSingleItem(i);
    expect(i.fields.date).toBe("2018-03-15");
    expect(out.join(" ")).toMatch(/year/i);
  });

  it("still corrects a bare year", async () => {
    const i = item("2018");
    await updateSingleItem(i);
    expect(i.fields.date).toBe("2021");
  });

  it("applyAutoUpdates never cuts a full date to a year", () => {
    const i = item("2021-03-15");
    applyAutoUpdates(i, {
      diffs: [{ field: "year", oldValue: "", newValue: "2020", isNew: true }],
      legislativeMatch: null, legislativeFields: null, mergedPaper: { authors: [] } as any,
    }, "silent");
    expect(i.fields.date).toBe("2021-03-15");
  });
});
