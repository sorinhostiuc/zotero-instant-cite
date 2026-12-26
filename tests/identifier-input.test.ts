import { describe, expect, it } from "vitest";
import { detectQueryType } from "../src/modules/utils/query-detector";
import { identifiersFromURL } from "../src/modules/utils/url-identifiers";

const LANCET = "10.1016/S0140-6736(05)67889-0";
const SICI = "10.1002/(SICI)1097-0258(19980815/30)17:15/16<1661::AID-SIM968>3.0.CO;2-2";

describe("DOI as pasted", () => {
  it.each([
    ["10.1234/abc.", "10.1234/abc"],
    ["10.1234/abc,", "10.1234/abc"],
    ["10.1234/abc;", "10.1234/abc"],
    ["10.1234/abc).", "10.1234/abc"],
    ["(10.1234/abc)", "10.1234/abc"],
    ["[10.1234/abc]", "10.1234/abc"],
    ["<https://doi.org/10.1234/abc>", "10.1234/abc"],
    ["doi.org/10.1234/abc", "10.1234/abc"],
    ["https://www.doi.org/10.1234/abc", "10.1234/abc"],
    ["DOI 10.1234/abc", "10.1234/abc"],
    ["DOI: https://doi.org/10.1234/abc.", "10.1234/abc"],
    ["10.1234%2Fabc", "10.1234/abc"],
    ["https://doi.org/10.1016/S0140-6736%2805%2967889-0", LANCET],
    [LANCET, LANCET],
    [LANCET + ".", LANCET],
    [SICI, SICI],
    ["doi:" + SICI + ".", SICI],
    ["10.1234/abc(1)", "10.1234/abc(1)"],
    ["10.1234/a[2]", "10.1234/a[2]"],
  ])("%s", (raw, value) => {
    expect(detectQueryType(raw)).toEqual({ type: "DOI", value });
  });

  it("keeps balanced brackets when the DOI comes from a publisher link", () => {
    expect(identifiersFromURL("https://example.org/doi/10.1234/abc(1)")).toEqual({ doi: "10.1234/abc(1)" });
    expect(identifiersFromURL("https://example.org/doi/10.1234/abc).")).toEqual({ doi: "10.1234/abc" });
  });
});

describe("PMID and ISBN as pasted", () => {
  it.each([
    ["PMID: 12345678.", "PMID", "12345678"],
    ["pmid12345678", "PMID", "12345678"],
    ["12345678,", "PMID", "12345678"],
    ["ISBN 978-0-306-40615-7.", "ISBN", "9780306406157"],
    ["ISBN-10: 0-8044-2957-x", "ISBN", "080442957X"],
    ["978\u20130306406157", "ISBN", "9780306406157"],
  ])("%s", (raw, type, value) => {
    expect(detectQueryType(raw)).toEqual({ type, value });
  });
});

describe("identifiers that are not valid", () => {
  it.each([
    ["10.1234/", "DOI"],
    ["DOI 10.12/x", "DOI"],
    ["PMID: 1234567890123", "PMID"],
    ["ISBN 978-0-306-40615-0", "ISBN"],
  ])("%s", (raw, kind) => {
    expect(detectQueryType(raw)).toMatchObject({ invalid: kind });
  });

  it.each(["doi registration agencies", "PMID coverage study", "ISBN history", "10.5 percent mortality", "978-0-306-40615-0"])(
    "leaves %s as a text search", (raw) => {
      expect(detectQueryType(raw)).toEqual({ type: "KEYWORD", value: raw });
    });

  // Only text shaped like an identifier can be a wrong one; the rest is a search
  it.each([
    "doi:banana", "DOI: a persistent identifier", "https://doi.org/10.5555/x (accessed 2020)",
    "PMID 2022 update", "PMID: 123abc", "PMID: mapping tool", "ISBN 2007 revision", "ISBN 13 digit transition",
    "10.1234", "doi:10/gf4x9q", "DOI:10.1000/xyz123 PMID: 12345",
  ])("searches for %s", (raw) => {
    expect(detectQueryType(raw)).toEqual({ type: "KEYWORD", value: raw });
  });

  it.each(["https://doi.org/gf4x9q", "https://doi.org/abc"])("reads the short link %s", (raw) => {
    expect(detectQueryType(raw)).toEqual({ type: "URL", value: raw });
  });

  it.each([["PMID: 0012345678", "12345678"], ["012345678", "12345678"]])("drops the leading zeros of %s", (raw, value) => {
    expect(detectQueryType(raw)).toEqual({ type: "PMID", value });
  });
});
