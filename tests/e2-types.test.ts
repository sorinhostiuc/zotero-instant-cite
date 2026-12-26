import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/modules/api/base-client", () => ({ fetchJSON: vi.fn(), fetchXML: vi.fn() }));

import { fetchJSON } from "../src/modules/api/base-client";
import { lookupCrossRefDOI } from "../src/modules/api/crossref";
import { mergePaperFields } from "../src/modules/auto-updater";
import { addToZotero } from "../src/modules/zotero-bridge";
import { fakeZotero } from "./helpers/fake-zotero";

async function crossref(extra: Record<string, unknown>) {
  vi.mocked(fetchJSON).mockResolvedValue({ message: { DOI: "10.1/x", title: ["A title long enough"], publisher: "Pub", ...extra } });
  return (await lookupCrossRefDOI("10.1/x")).results[0];
}
const save = async (paper: any) => (await addToZotero(paper, true)) as any;
const creators = (item: any) => item.creators.map((c: any) => `${c.lastName}:${c.creatorType}`);
const AUTHOR = [{ family: "Pop", given: "Ion" }], EDITOR = [{ family: "Ene", given: "Ana" }];

beforeEach(() => { vi.mocked(fetchJSON).mockReset(); fakeZotero(); });

describe("META-06 roles", () => {
  it("keeps editors and translators apart from authors", async () => {
    const item = await save(await crossref({ type: "book-chapter", author: AUTHOR, editor: EDITOR,
      translator: [{ family: "Dan", given: "D" }], "container-title": ["The Book"] }));
    expect(creators(item)).toEqual(["Pop:author", "Ene:editor", "Dan:translator"]);
    expect([item.itemType, item.fields.bookTitle, item.fields.publisher]).toEqual(["bookSection", "The Book", "Pub"]);
  });
  it("saves an edited book as a book with editors, published by its publisher", async () => {
    const item = await save(await crossref({ type: "edited-book", editor: EDITOR, "container-title": ["A Series"] }));
    expect([item.itemType, item.fields.publisher]).toEqual(["book", "Pub"]);
    expect(creators(item)).toEqual(["Ene:editor"]);
  });
  it("uses contributor where the item type has no such role", async () => {
    fakeZotero((role) => role !== "editor");
    const item = await save(await crossref({ type: "report", author: AUTHOR, editor: EDITOR }));
    expect(creators(item)).toEqual(["Pop:author", "Ene:contributor"]);
  });
  it("does not count editors as missing authors", async () => {
    const current = await crossref({ type: "book", author: AUTHOR });
    const match = await crossref({ type: "book", author: AUTHOR, editor: EDITOR });
    expect(mergePaperFields(current, match).map(d => d.field)).not.toContain("authors");
  });
});

describe("CAU-04 types and their fields", () => {
  it("saves a conference paper with its proceedings", async () => {
    const item = await save(await crossref({ type: "proceedings-article", "container-title": ["Proc. X"], event: { name: "X 2020" } }));
    expect([item.itemType, item.fields.proceedingsTitle, item.fields.conferenceName, item.fields.publisher])
      .toEqual(["conferencePaper", "Proc. X", "X 2020", "Pub"]);
    expect(item.fields.publicationTitle).toBeUndefined();
  });
  it("saves a preprint with its repository and no journal", async () => {
    const paper = await crossref({ type: "posted-content", institution: [{ name: "bioRxiv" }] });
    expect(paper.journal).toBeFalsy();
    const item = await save(paper);
    expect([item.itemType, item.fields.repository, item.fields.publicationTitle]).toEqual(["preprint", "bioRxiv", undefined]);
  });
  it("saves a report with its institution", async () => {
    const item = await save(await crossref({ type: "report" }));
    expect([item.itemType, item.fields.institution]).toEqual(["report", "Pub"]);
  });
  it("saves a thesis with its university, a book as a book", async () => {
    const thesis = await save(await crossref({ type: "dissertation", institution: [{ name: "Uni" }] }));
    expect([thesis.itemType, thesis.fields.university]).toEqual(["thesis", "Uni"]);
    expect((await save(await crossref({ type: "proceedings" }))).itemType).toBe("book");
  });
  it("never puts a publisher in the place of a journal", async () => {
    expect((await crossref({ type: "journal-article" })).journal).toBeFalsy();
  });
});

it("M9 saves a report with the institution and number CrossRef gives", async () => {
  const item = await save(await crossref({ type: "report", institution: [{ name: "National Institute of X" }], number: "TR-12" }));
  expect([item.fields.institution, item.fields.reportNumber]).toEqual(["National Institute of X", "TR-12"]);
});
