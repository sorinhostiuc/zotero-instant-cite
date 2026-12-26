import { describe, expect, it, vi } from "vitest";

vi.mock("../src/modules/preferences", () => ({ isAutoDownloadPDF: () => false }));
vi.mock("../src/modules/api/web-page", () => ({ translatorItemForSaving: vi.fn() }));

import { addToZotero } from "../src/modules/zotero-bridge";
import { au, createItem, installZotero, rec } from "./meta-helpers";

const title = "Forensic pathology of blunt trauma";
const item = (fields: Record<string, string>, creators: any[] = [], type = "journalArticle") =>
  createItem(type, { title, date: "2020", ...fields }, creators, 7);

async function reuses(existing: any, paper: Record<string, any>) {
  installZotero([existing]);
  const p: any = rec({ title: existing.fields.title, year: 2020, ...paper });
  const hit = await addToZotero({ ...p }, true).catch(() => null);
  return hit === existing;
}
const knight = { firstName: "Bernard", lastName: "Knight" };

describe("META-01 reuse of library items", () => {
  it("does not reuse another author's work with the same title", async () => {
    expect(await reuses(item({ date: "2019" }, [knight], "book"), { authors: [au("Payne-James", "Jason")], itemType: "book" })).toBe(false);
  });
  it("does not reuse a namesake with other initials", async () => {
    expect(await reuses(item({}, [{ firstName: "A", lastName: "Popescu" }]), { authors: [au("Popescu", "B")] })).toBe(false);
  });
  it("reuses the same work, with or without diacritics", async () => {
    expect(await reuses(item({}, [{ firstName: "Ion", lastName: "Ștefănescu" }]), { authors: [au("Stefanescu", "I")] })).toBe(true);
    expect(await reuses(item({}, [knight]), { authors: [au("Knight", "B")] })).toBe(true);
  });
  it("keeps matching by DOI whatever the authors", async () => {
    expect(await reuses(item({ DOI: "10.1234/a.1" }, [knight]), { doi: "10.1234/a.1", authors: [au("Other", "X")] })).toBe(true);
  });
  it("never reuses a generic title without authors on both sides", async () => {
    for (const t of ["Editorial", "Introduction"]) {
      expect(await reuses(item({ title: t + "       " }, []), { authors: [au("Pop", "I")] })).toBe(false);
      expect(await reuses(createItem("journalArticle", { title: "Editorial note", date: "2020" }, [], 7), { authors: [] })).toBe(false);
    }
  });
  it("with authors on one side needs a distinctive title, equal year and container", async () => {
    expect(await reuses(item({}), { authors: [au("Pop", "I")] })).toBe(true);
    expect(await reuses(item({ date: "2021" }), { authors: [au("Pop", "I")] })).toBe(false);
    expect(await reuses(item({ date: "" }), { authors: [au("Pop", "I")] })).toBe(false);
    expect(await reuses(item({ publicationTitle: "Medicina" }), { authors: [au("Pop", "I")], journal: "Forensic Science International" })).toBe(false);
  });
  it("reuses a statute that names no authors", async () => {
    expect(await reuses(item({ title: "Legea nr. 46/2003 a pacientului" }, [], "statute"), { authors: [], itemType: "statute" })).toBe(true);
  });
  it("separates preprint and published version, and another ISBN", async () => {
    expect(await reuses(item({}, [knight], "preprint"), { authors: [au("Knight", "B")], itemType: "journalArticle" })).toBe(false);
    expect(await reuses(item({ ISBN: "9780340982303" }, [knight], "book"),
      { authors: [au("Knight", "B")], isbn: "9781444164886", itemType: "book" })).toBe(false);
  });
});

describe("META-07 library lookup ignores diacritics", () => {
  const title = "Consimțământul şi autonomia pacienţilor";
  const run = async (family: string) => {
    installZotero([createItem("journalArticle", { title, date: "2019" }, [{ firstName: "Ion", lastName: "Ștefănescu" }], 7)]);
    const z = (globalThis as any).Zotero;
    z.DB = { queryAsync: vi.fn().mockResolvedValue([{ itemID: 7, value: title }]) };
    z.ItemFields = { getID: () => 1 };
    z.Items.getAsync = async (ids: number[]) => z.Items.get(ids);
    return addToZotero({ title: "Consimtamantul si autonomia pacientilor", year: 2019, itemType: "journalArticle", authors: [au(family, "I")] } as any, true);
  };

  it("finds the item written with diacritics", async () => {
    expect((await run("Stefanescu")).id).toBe(7);
  });

  it("still asks for the same author", async () => {
    expect((await run("Else")).id).not.toBe(7);
  });
});
