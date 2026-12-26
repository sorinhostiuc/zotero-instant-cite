import { describe, expect, it } from "vitest";
import { isCorporateAuthor } from "../src/modules/utils/names";

describe("institutions written in derived and foreign forms", () => {
  it.each([
    "Karolinska Institutet", "Institutul Cantacuzino", "Tribunalul București", "Bureau Veritas", "Comisia Europeană",
    "Commissione Europea", "Groupe Cochrane", "Groupe de Travail", "Workgroup on Sepsis", "Subcommittee X",
    "Intergroup Trial", "Interagency Panel", "Tax Court", "Weather Bureau", "US Court", "Massachusetts Land Court",
    "Vermont Superior Court", "Maine Business Court", "Surrogate's Court", "Bankruptcy Court, D. Maryland",
  ])("%s", name => expect(isCorporateAuthor(name)).toBe(true));
});

describe("people are still people", () => {
  it.each([
    "Kate Courtney", "Michel Bureau", "Bureau Michel", "Bureau, Michel", "McCourt", "S.A. Khan", "Khan, S.A.",
    "Court John", "Margaret Court", "Ana Betancourt", "John Teamer", "Peter Grouper", "Emma Clinich",
    "Jean Networker", "Christopher Collegeman",
  ])("%s", name => expect(isCorporateAuthor(name)).toBe(false));
});

describe("M6 only real derived forms name a group", () => {
  it.each([
    "Ana Comisia", "Maria Europea", "Pierre Europeen", "Vasile Institutoru", "Marie Institutrice",
    "Joan Hospitalet", "Ana Institutescu", "Anna Land Court",
  ])("%s is a person", name => expect(isCorporateAuthor(name)).toBe(false));
  it.each([
    "Comisia de Etica", "Uniunea Europeană", "European Society", "Commissione Europea", "Karolinska Institutet",
    "National Institutes of Health", "Instituto Carlos III", "Tribunalul București", "Hospital Clinic",
    "Recovery Collaborators", "Laboratoire Pasteur", "Massachusetts Land Court", "Municipal Court",
    "Probate Court", "Juvenile Court",
  ])("%s is an institution", name => expect(isCorporateAuthor(name)).toBe(true));
});
