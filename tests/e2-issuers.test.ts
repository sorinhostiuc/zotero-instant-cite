import { describe, it, expect } from "vitest";
import { parseSPARQLResults } from "../src/modules/api/eurlex";
import { parseRoLexResults } from "../src/modules/api/ro-lex";

const eu = (title: string) => parseSPARQLResults({ results: { bindings: [
  { work: { value: "http://publications.europa.eu/resource/cellar/1" }, title: { value: title } }] } } as any)[0].authors.map(a => a.name);
const ro = (doc_type: string, title: string) =>
  parseRoLexResults({ total: 1, hits: [{ source_id: "1", doc_type, title }] } as any)[0].authors.map(a => a.name);

describe("CAU-03 EUR-Lex issuer only as the title states it", () => {
  it.each([
    ["Regulation (EU) 2016/679 of the European Parliament and of the Council of 27 April 2016 on data", "European Parliament and Council of the European Union"],
    ["Directive 95/46/EC of the European Parliament and of the Council of 24 October 1995", "European Parliament and Council of the European Union"],
    ["Commission Implementing Regulation (EU) 2021/1 of 1 January 2021", "European Commission"],
    ["Council Directive 93/13/EEC of 5 April 1993", "Council of the European Union"],
    ["Regulation (EU) No 1/2014 of the European Central Bank of 1 January 2014", "European Central Bank"],
    ["Judgment of the Court (Grand Chamber) of 13 May 2014", "Court of Justice of the European Union"],
    ["Judgment of the General Court (Fifth Chamber) of 1 June 2020", "General Court of the European Union"],
  ])("%s", (title, issuer) => expect(eu(title)).toEqual([issuer]));
  it.each([
    "Opinion of Advocate General Kokott delivered on 1 June 2020",
    "Decision No 1/2000 of the EU-Turkey Association Council of 1 January 2000",
    "Corrigendum to Regulation (EU) 2016/679 of the European Parliament and of the Council",
    "Decision (EU) 2020/1 of 1 January 2020 amending a decision of the Commission",
  ])("no creator: %s", title => expect(eu(title)).toEqual([]));
});

describe("CAU-03 RO-Lex issuer only as the act states it", () => {
  it.each([
    ["HG", "HOTĂRÂRE nr. 1/2020 pentru aprobare", "Guvernul României"],
    ["OUG", "ORDONANȚĂ DE URGENȚĂ nr. 150/2022", "Guvernul României"],
    ["ORDIN", "ORDINUL ministrului sănătății nr. 961/2016 pentru aprobarea Normelor", "Ministrul sănătății"],
    ["ORDIN", "ORDIN al președintelui Casei Naționale de Asigurări de Sănătate nr. 1/2020", "Președintele Casei Naționale de Asigurări de Sănătate"],
    ["ORDIN", "Ordinul Autorității Naționale Sanitare Veterinare nr. 5 din 2019", "Autoritatea Națională Sanitare Veterinare"],
    ["HOTARARE", "Hotărârea Guvernului nr. 2/2020", "Guvernul României"],
  ])("%s %s", (type, title, issuer) => expect(ro(type, title)).toEqual([issuer]));
  it.each([
    ["ORDIN", "ORDIN nr. 961/2016 pentru aprobarea Normelor"],
    ["ORDIN", "ORDINUL ministrului sănătății și al ministrului muncii nr. 1/2020"],
    ["LEGE", "LEGE nr. 95/2006 privind reforma în domeniul sănătății"],
    ["DECRET", "DECRET nr. 1/2020 pentru promulgare"],
    ["HOTARARE", "HOTĂRÂRE nr. 3/2020 privind statutul"],
    ["ALTCEVA", "Act oarecare"],
  ])("no creator: %s %s", (type, title) => expect(ro(type, title)).toEqual([]));
});

describe("M3 an issuer that cannot be verified stays empty", () => {
  it("names the Court of First Instance as itself", () => expect(eu("Judgment of the Court of First Instance (Third Chamber) of 12 May 2004"))
    .toEqual(["Court of First Instance of the European Communities"]));
  it("does not read another court of the same opening as the Court of Justice", () =>
    expect(eu("Judgment of the Court of Arbitration of 1 May 2010")).toEqual([]));
  it.each([
    ["Ordinul ministrului sănătății pentru aprobarea Normelor la Legea nr. 95/2006", "Ministrul sănătății"],
    ["Ordinul ministrului sănătății privind modificarea Ordinului nr. 5/2006", "Ministrul sănătății"],
    ["ORDIN al președintelui Agenției Naționale pentru Protecția Mediului nr. 3/2010", "Președintele Agenției Naționale pentru Protecția Mediului"],
    ["Ordinul ministrului muncii, familiei și protecției sociale nr. 1/2011", "Ministrul muncii, familiei și protecției sociale"],
  ])("cuts the subject: %s", (title, issuer) => expect(ro("ORDIN", title)).toEqual([issuer]));
  it.each([
    ["ORDIN", "ORDINUL ministrului sănătății și ministrului justiției nr. 1/2 din 2000"],
    ["ORDIN", "ORDINUL ministrului sănătății, ministrului justiției nr. 1/2000"],
    ["ORDIN", "Ordinul ministrului sănătății și președintelui CNAS nr. 1/2018"],
    ["ORDIN", "Ordinul ministrului sănătății - președintelui CNAS nr. 397/836/2018"],
    ["HOTARARE", "Hotărârea Guvernului Republicii Moldova nr. 2/2020"],
    ["HG", "HOTĂRÂRE a Guvernului Republicii Moldova nr. 2/2020"],
  ])("no creator: %s %s", (type, title) => expect(ro(type, title)).toEqual([]));
  it("does not give a Moldovan source the Romanian Government", () => expect(parseRoLexResults({ hits: [
    { doc_type: "HG", title: "HOTĂRÂRE nr. 2/2020", url_source: "https://www.legis.md/cautare/getResults?doc_id=1" },
  ] } as any)[0].authors).toEqual([]));
  it("keeps the Government for a Romanian act about Moldova", () =>
    expect(ro("HG", "HOTĂRÂRE nr. 1/2020 privind acordul cu Guvernul Republicii Moldova")).toEqual(["Guvernul României"]));
});

it("keeps a comparison in a RO-Lex snippet", () => {
  const hit = { title: "LEGE nr. 1/2020", doc_type: "LEGE", snippet: "pragul <b>p</b> < 0,05 și > 1" };
  expect(parseRoLexResults({ hits: [hit] } as any)[0].abstract).toBe("pragul p < 0,05 și > 1");
});

describe("M3 the subject and a slash stay out of the name", () => {
  it.each([
    "Ordinul ministrului sănătății pentru înlocuirea anexei la Ordinul nr. 5/2006",
    "Ordinul ministrului sănătății de aprobare a normelor nr. 5/2006",
  ])("cuts: %s", title => expect(ro("ORDIN", title)).toEqual(["Ministrul sănătății"]));
  it.each([
    "Ordinul ministrului sănătății/ministrului justiției nr. 1/2000",
    "Ordinul ministrului sănătății / președintelui CNAS nr. 397/836/2018",
    "Ordinul ministrului sănătății pentru desfășurare a activității nr. 3/2010",
  ])("no creator: %s", title => expect(ro("ORDIN", title)).toEqual([]));
});
