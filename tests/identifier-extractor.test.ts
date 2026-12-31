import { describe, expect, it } from "vitest";
import { extractIdentifiers, looksLikeReference } from "../src/modules/utils/identifier-extractor";
import cases from "./fixtures/identifier-cases.json";

type Case = { name: string; text: string; ids: string[]; alt?: string[]; dup?: number; loose?: string[] };

describe("extractIdentifiers", () => {
  it.each(cases as Case[])("$name", ({ text, ids, alt, dup, loose }) => {
    const found = extractIdentifiers(text);
    expect(found.ids.map(i => `${i.kind}:${i.value}`)).toEqual(ids);
    for (const a of alt ?? []) expect(found.ids[0].alternatives).toContain(a);
    if (dup !== undefined) expect(found.duplicates).toBe(dup);
    if (loose) expect(found.loose).toEqual(loose);
  });

  it("points into the original text", () => {
    const text = "<p>Zero\u200bwidth &amp; soft: doi:10.1136&#47;bmj\u00ad.n71.</p> PMID:&nbsp;33782057";
    const [doi, pmid] = extractIdentifiers(text).ids;
    expect(doi.raw).toBe("10.1136&#47;bmj\u00ad.n71");
    expect(text.slice(doi.start, doi.end)).toBe(doi.raw);
    expect(pmid.raw).toBe("33782057");
    expect(text.slice(pmid.start, pmid.end)).toBe("33782057");
  });

  it("keeps the offsets of a DOI broken over two lines", () => {
    const text = "see 10.1038/s41586-020-\r\n2649-2 end";
    const [id] = extractIdentifiers(text).ids;
    expect(id.raw).toBe("10.1038/s41586-020-\r\n2649-2");
    expect(text.slice(id.start, id.end)).toBe(id.raw);
  });

  it.each([
    ["an unbroken run", "10.1234/" + "a".repeat(200_000)],
    ["many brackets", "10.1234/" + "(".repeat(100_000) + ")".repeat(100_000)],
    ["many prefixes", "10.1234/".repeat(25_000)],
    ["many broken lines", "10.1234/ab-\n".repeat(16_000)],
    ["open tags", "<a ".repeat(70_000)],
    ["open links", "[a](".repeat(50_000)],
    ["labels", "PMID: ISBN ".repeat(18_000)],
    ["digits", "978-".repeat(50_000)],
    ["names", "Smith, A. ".repeat(20_000)],
    ["a long reference list", "1. Smith JA, Jones B. A title. J Test. 2019;1(2):3-4. doi: 10.1136/bmj.n71.\n".repeat(2700)],
  ])("reads 200 KB of %s quickly", (_name, text) => {
    const start = performance.now();
    extractIdentifiers(text);
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it("tells a reference from a paragraph", () => {
    expect(looksLikeReference("[2] Jones B, Smith A. Title of the work. Lancet. 2005;366:1-2.")).toBe(true);
    expect(looksLikeReference("The results of 2005 were not reproduced by any later group of authors.")).toBe(false);
  });
});

describe("DOIs next to other columns", () => {
  const dois = (text: string) => extractIdentifiers(text).ids.filter(i => i.kind === "DOI").map(i => i.value);
  it.each([
    ["Author,Year,DOI,Journal\nSmith,2020,10.5555/a1,Materials\nPop,2021,10.5555/a2,X", ["10.5555/a1", "10.5555/a2"]],
    ["13054692,10.1038/171737a0", ["10.1038/171737a0"]],
    ["Nature 171, 737-8,10.1038/171737a0", ["10.1038/171737a0"]],
    ["Nature 2020.10.1038/s41586-020-2649-2", ["10.1038/s41586-020-2649-2"]],
    ["Ionescu;10.5555/a1;12-19\nPop;10.5555/a2;3-4", ["10.5555/a1", "10.5555/a2"]],
    ["Ionescu,10.5555/a1,12-19", ["10.5555/a1"]],
    ["10.1002/(SICI)1097-0258(19980815)17:15/16\n<1661::AID-SIM968>3.0.CO;2-2", ["10.1002/(SICI)1097-0258(19980815)17:15/16<1661::AID-SIM968>3.0.CO;2-2"]],
    ["10.5555/vol-2x_ (2020)", ["10.5555/vol-2x"]],
    ['<meta name="citation_doi" content="10.5555/meta.1">', ["10.5555/meta.1"]],
    ['<span class="Z3988" title="ctx_ver=Z39.88-2004&amp;rft_id=info%3Adoi%2F10.5555%2Fcoins.1&amp;rft.date=2020"></span>', ["10.5555/coins.1"]],
    ["https://doi.org/10.1038%252F171737a0", ["10.1038/171737a0"]],
    ["│10.5555/a1│ ~~10.5555/a2~~ 10.5555/a3。 10.5555/a4\u{1F600} 10.5555/a5%E2%80%8B 10.5555/a6%zz", ["10.5555/a1", "10.5555/a2", "10.5555/a3", "10.5555/a4", "10.5555/a5", "10.5555/a6"]],
    ["10.5555/a1—available 10.5555/a2…and 10.5555/a3’s 10.5555/b—12", ["10.5555/a1", "10.5555/a2", "10.5555/a3", "10.5555/b-12"]],
    ["A;10.1002/(SICI)1097-0258(19980815)17:15<1661::AID-SIM968>3.0.CO;2-2;12-19", ["10.1002/(SICI)1097-0258(19980815)17:15<1661::AID-SIM968>3.0.CO;2-2"]],
    ["A;10.1002/(sici)1097-0258(19980815)17:15<1661::aid-sim968>3.0.co;2-2;12-19", ["10.1002/(sici)1097-0258(19980815)17:15<1661::aid-sim968>3.0.co;2-2"]],
    ["J Test 5, 12-19.10.5555/a1", ["10.5555/a1"]],
    ["version v1.10.2019/release and 3.10.1234/abcd and 210.1038/abcd and 1-2.10.1234/x86", []],
  ] as Array<[string, string[]]>)("%s", (text, expected) => { expect(dois(text)).toEqual(expected); });

  it("keeps the other reading of a number after a comma and of a final period", () => {
    expect(extractIdentifiers("see 10.5555/a1,12-19 there").ids[0].alternatives).toContain("10.5555/a1");
    expect(extractIdentifiers("10.5555/etal., next").ids[0]).toMatchObject({ value: "10.5555/etal", alternatives: ["10.5555/etal."] });
  });

  it("reads the PMID and ISBN in the addresses of Europe PMC and Open Library", () => {
    const { ids } = extractIdentifiers("https://europepmc.org/article/MED/13054692 https://openlibrary.org/isbn/9780306406157");
    expect(ids.map(i => `${i.kind}:${i.value}`)).toEqual(["PMID:13054692", "ISBN:9780306406157"]);
  });
});
