import { describe, it, expect, vi, beforeEach } from "vitest";
import { fetchJSON } from "../src/modules/api/base-client";
import { lookupOpenAIREDoi, parseOpenAIREResults, searchOpenAIRE } from "../src/modules/api/openaire";
import { buildItem } from "../src/modules/zotero-bridge";
import { fakeZotero } from "./helpers/fake-zotero";
import records from "./fixtures/openaire-response.json";

vi.mock("../src/modules/api/base-client", () => ({ fetchJSON: vi.fn() }));
const fetch = vi.mocked(fetchJSON);
const reply = (...results: unknown[]) => ({ header: { numFound: results.length }, results });
const parse = (name: keyof typeof records) => parseOpenAIREResults(reply(records[name]))[0];
const asked = () => new URL(fetch.mock.calls[0][0]).searchParams;

beforeEach(() => { fetch.mockReset().mockResolvedValue(reply()); });

describe("OpenAIRE records", () => {
  it("reads a journal article from its own version", () => {
    expect(parse("article")).toMatchObject({
      statedType: "journalArticle", journal: "PLOS ONE", volume: "12", pages: "e0185809", year: 2017,
      doi: "10.1371/journal.pone.0185809", pmid: "29045418", isOpenAccess: true, sources: ["OpenAIRE"],
    });
    expect(parse("article").itemType).toBeUndefined();
    expect(parse("article").authors[0]).toMatchObject({ firstName: "Caspar A.", lastName: "Hallmann" });
  });

  it("takes the DOI of the only reviewed version among reposted copies", () => {
    expect(parse("manyVersions")).toMatchObject({ doi: "10.1038/sdata.2016.18", journal: "Scientific Data" });
    expect(parse("manyVersions").conflicting).toBeUndefined();
  });

  it("gives no DOI, no version and no DOI address when the versions cannot be told apart", () => {
    const set = parse("datasetVersions");
    expect(set).toMatchObject({ itemType: "dataset", conflicting: true, year: 2024 });
    expect(set.doi).toBeUndefined();
    expect(set.version).toBeUndefined();
    expect(set.url ?? "").not.toMatch(/doi\.org/);
  });

  it("maps theses, software, reports, preprints, chapters and proceedings", () => {
    expect(parse("masterThesis")).toMatchObject({ itemType: "thesis", thesisType: "Master thesis" });
    expect(parse("masterThesis").publisher).toBeUndefined();
    expect(parse("software")).toMatchObject({ itemType: "computerProgram", publisher: "Zenodo" });
    expect(parse("report")).toMatchObject({ itemType: "report", authors: [] });
    expect(parse("ssrnPreprint")).toMatchObject({ itemType: "preprint", journal: "" });
    expect(parse("chapter")).toMatchObject({ itemType: "bookSection", journal: "" });
    expect(parse("conference")).toMatchObject({ itemType: "conferencePaper", pages: "1-6" });
    expect(parse("conference").authors[1].name).toBe("Peng Wang");
  });

  it("calls what is not clear a document, never an article", () => {
    expect(parse("articleNoVenue")).toMatchObject({ itemType: "document", url: expect.stringMatching(/^https:/) });
    expect(parse("annotationRecord").itemType).toBe("document");
    const bare = parseOpenAIREResults(reply({ id: "x", type: "publication", mainTitle: "Only a title" }))[0];
    expect(bare).toMatchObject({ itemType: "document", year: 0, authors: [], isOpenAccess: false });
    for (const key of ["doi", "journal", "publisher", "abstract", "pages"] as const) expect(bare[key] || undefined).toBeUndefined();
  });

  it("knows a preprint by the DOI of its server, when no journal is named", () => {
    const of = (doi: string, type: string) => parseOpenAIREResults(reply({
      id: "x", type: "publication", mainTitle: "T", instances: [{ type, pids: [{ scheme: "doi", value: doi }] }],
    }))[0].itemType;
    expect(of("10.2196/preprints.12345", "Article")).toBe("preprint");
    expect(of("10.2196/preprints.12345", "Other literature type")).toBe("preprint");
    expect(of("10.2196/12345", "Other literature type")).toBe("document");
  });

  it("says open access only where the version declares it", () => {
    const record = structuredClone(records.article) as any;
    for (const i of record.instances) i.accessRight = { label: "CLOSED" };
    record.bestAccessRight = { label: "OPEN" };
    expect(parseOpenAIREResults(reply(record))[0].isOpenAccess).toBe(false);
  });

  it("leaves out records without a title and placeholder dates", () => {
    expect(parseOpenAIREResults(reply({ id: "x" }))).toEqual([]);
    expect(parseOpenAIREResults(reply({ id: "x", mainTitle: "T", publicationDate: "9999-01-01" }))[0].year).toBe(0);
  });
});

describe("OpenAIRE requests", () => {
  it("looks a DOI up by pid and keeps the DOI asked for", async () => {
    fetch.mockResolvedValue(reply(records.annotationRecord, records.manyVersions));
    const found = await searchOpenAIRE({ query: "https://doi.org/10.1038/SDATA.2016.18" });
    expect(asked().get("pid")).toBe(`"10.1038/SDATA.2016.18"`);
    expect(found.results).toHaveLength(1);
    expect(found.results[0].statedType).toBe("journalArticle");
  });

  it("marks a reposted copy whose record describes the published work", async () => {
    fetch.mockResolvedValue(reply(records.manyVersions));
    const [copy] = (await lookupOpenAIREDoi("10.5281/zenodo.19671457")).results;
    expect(copy).toMatchObject({ doi: "10.5281/zenodo.19671457", conflicting: true });
    expect(copy.journal || "").toBe("");
  });

  it("does not give one journal's venue to the same statement in another", async () => {
    const instance = (doi: string, host: string) =>
      ({ type: "Article", refereed: "peerReviewed", publicationDate: "2021-03-29", pids: [{ scheme: "doi", value: doi }], hostedBy: { value: host } });
    const statement = { id: "s", type: "publication", mainTitle: "A statement printed in three journals", publicationDate: "2020-09-14",
      container: { name: "Systematic Reviews", issnOnline: "2046-4053", vol: "10", sp: "1", ep: "9" },
      instances: [instance("10.1186/s1", "Systematic Reviews"), instance("10.1136/b1", "BMJ"), instance("10.31222/p1", "Unknown Repository")] };
    const look = async (doi: string) => {
      fetch.mockResolvedValue(reply(statement));
      return (await lookupOpenAIREDoi(doi)).results[0];
    };
    for (const doi of ["10.1136/b1", "10.31222/p1"]) {
      const paper = await look(doi);
      expect(paper).toMatchObject({ doi, conflicting: true });
      expect([paper.journal || "", paper.volume, paper.pages, paper.issn]).toEqual(["", undefined, undefined, undefined]);
    }
    expect(await look("10.1186/s1")).toMatchObject({ journal: "Systematic Reviews", volume: "10" });
    expect((await look("10.1186/s1")).conflicting).toBeUndefined();
  });

  it("ignores a record that only mentions the DOI, and an unknown DOI", async () => {
    fetch.mockResolvedValue(reply(records.article));
    expect((await lookupOpenAIREDoi("10.9999/other")).results).toEqual([]);
    fetch.mockResolvedValue(reply());
    expect((await lookupOpenAIREDoi("10.9999/nothing")).totalCount).toBe(0);
  });

  it("sends words without query syntax, with years, type and open access", async () => {
    await searchOpenAIRE({ query: "Law (and) ethics: AND \"end-of-life\" OR not?", yearFrom: 2019, yearTo: 2020, openAccessOnly: true });
    expect(asked().get("search")).toBe("Law and ethics and end-of-life or not");
    expect(asked().get("fromPublicationDate")).toBe("2019");
    expect(asked().get("toPublicationDate")).toBe("2020");
    expect(asked().get("accessRightLabel")).toBe(`"Open Access"`);
  });

  it("uses the fields of the advanced search", async () => {
    await searchOpenAIRE({ query: "x y z", fields: { text: "consent", title: "Informed consent", author: "Pop", itemType: "thesis" } });
    expect(asked().get("search")).toBe("consent");
    expect(asked().get("mainTitle")).toBe("Informed consent");
    expect(asked().get("authorFullName")).toBe("Pop");
    expect(asked().get("instanceType")).toContain(`"Doctoral thesis" OR "Master thesis"`);
  });

  it("asks nothing for an ISBN, a legal search or syntax alone", async () => {
    for (const options of [{ query: "9780262033848" }, { query: "x", fields: { itemType: "legal" as const } }, { query: "(?)" }]) {
      expect((await searchOpenAIRE(options)).results).toEqual([]);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("passes on an error and refuses a reply without results", async () => {
    fetch.mockRejectedValue(new Error("HTTP 429: Too Many Requests"));
    await expect(searchOpenAIRE({ query: "consent" })).rejects.toThrow("429");
    fetch.mockResolvedValue({ message: "?" });
    await expect(lookupOpenAIREDoi("10.1000/x")).rejects.toThrow("invalid reply");
  });
});

describe("saving the new types", () => {
  const creators = (type: string, itemType: string) => !(["computerProgram"].includes(itemType) && type === "author");
  const save = async (name: keyof typeof records) => {
    fakeZotero();
    return (await buildItem(parse(name))) as any;
  };

  it("fills the fields of each type", async () => {
    expect((await save("masterThesis")).fields.thesisType).toBe("Master thesis");
    expect((await save("datasetVersions")).fields.repository).toBe("OpenAIRE");
    expect((await save("software")).fields).toMatchObject({ company: "Zenodo", url: expect.any(String) });
    expect((await save("ssrnPreprint")).fields.repository).toBe("Elsevier BV");
    expect((await save("report")).fields.institution).toContain("National Center");
    expect((await save("articleNoVenue")).fields.url).toContain("ibn.idsi.md");
  });

  it("names the author of a program its programmer", async () => {
    fakeZotero(creators);
    (globalThis as any).Zotero.CreatorTypes.getPrimaryIDForType = () => "programmer";
    (globalThis as any).Zotero.CreatorTypes.getName = (id: string) => id;
    const item = (await buildItem(parse("software"))) as any;
    expect(item.creators[0].creatorType).toBe("programmer");
  });
});
