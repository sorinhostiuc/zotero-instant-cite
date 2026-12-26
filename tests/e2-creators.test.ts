import { describe, it, expect } from "vitest";
import { isCorporateAuthor, parseAuthorName } from "../src/modules/utils/names";

describe("CAU-01 a substring does not turn a person into an institution", () => {
  it.each([
    "Courtney Smith", "Michel Bureau", "Ann McCourt", "Margaret Court", "S.A. Khan", "Khan, S.A.",
    "Ana Betancourt", "Teamer J", "Grouper Ann", "Kingdomson J", "Paneth J", "Clinical Jones",
    "Michel de Bureau",
  ])("%s is a person", name => expect(isCorporateAuthor(name)).toBe(false));

  it.each([
    "Supreme Court", "Court of Appeals", "Federal Bureau of Investigation", "Census Bureau",
    "Recovery Collaborative Group", "COVID Collaborators", "Cochrane Collaboration", "Robert Koch Institute",
    "American Cancer Society", "Royal Societies", "Universities UK", "National Laboratories", "Health Agencies",
    "Ministry of Health", "World Health Organization", "Petrom S.A.", "Acme S.R.L.", "Acme Inc.", "Pfizer Ltd",
    "European Commission", "Human Mortality Database", "Sleep Consortia", "Tribunalul Bucuresti Court of Law",
  ])("%s stays an institution", name => expect(isCorporateAuthor(name)).toBe(true));
});

describe("CAU-01 name suffixes", () => {
  it.each([
    ["Martin King Jr.", "King", "Martin, Jr."],
    ["Martin Luther King, Jr.", "King", "Martin Luther, Jr."],
    ["King Jr., Martin", "King", "Martin, Jr."],
    ["King, Martin, Jr.", "King", "Martin, Jr."],
    ["John Smith III", "Smith", "John, III"],
    ["Smith JA Jr", "Smith", "JA, Jr"],
    ["John Smith Sr", "Smith", "John, Sr"],
    // Two words only: which one is the surname is not knowable, so nothing moves.
    ["King Jr.", "King Jr.", ""],
    // "II" after one word reads as initials, as before.
    ["Smith II", "Smith", "II"],
  ])("%s", (name, lastName, firstName) => expect(parseAuthorName(name)).toEqual({ lastName, firstName }));
});
