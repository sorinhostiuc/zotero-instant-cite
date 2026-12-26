import { describe, expect, it } from "vitest";
import { certainMatch } from "../src/modules/utils/match";
import { au } from "./meta-helpers";

const own = {
  title: "Burnout among hospital staff in the pandemic", year: 2020,
  creators: [{ firstName: "Ana", lastName: "Pop" }], container: "Romanian Journal of Psychiatry",
};
const record = { title: own.title, year: 2020, authors: [au("Pop", "Ana")] };
const certain = (o: object, r: object) => certainMatch({ ...own, ...o } as any, { ...record, ...r } as any, false);

describe("META-02 title hit in another journal", () => {
  it("is not certain when only one side gives volume and pages", () => {
    expect(certain({}, { doi: "10.1000/x", journal: "Hospital Chaplaincy Today", volume: "90", pages: "700-9" })).toBe(false);
    expect(certain({ volume: "4", pages: "1-9" }, { doi: "10.1000/x", journal: "Hospital Chaplaincy Today" })).toBe(false);
  });
  it.each(["10.2196/preprints.12345", "10.1590/SciELOPreprints.123", "10.33774/coe-2020-abc"])(
    "recognises the preprint DOI %s without a venue", doi => {
      expect(certain({}, { doi })).toBe(false);
    });
  it("stays certain in the same journal, or when no journal is given on one side", () => {
    expect(certain({}, { doi: "10.1000/x", journal: "Romanian Journal of Psychiatry", volume: "4" })).toBe(true);
    expect(certain({ container: undefined }, { doi: "10.2196/12345", journal: "J Med Internet Res" })).toBe(true);
  });
});
