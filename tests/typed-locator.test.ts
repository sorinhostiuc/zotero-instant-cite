import { describe, expect, it } from "vitest";
import { comesFrom, pastedReference, splitLocator } from "../src/modules/utils/typed-locator";

describe("a page typed after a search", () => {
  it.each([
    ["popescu consent p. 45", "popescu consent", "45"],
    ["popescu consent p.45", "popescu consent", "45"],
    ["popescu consent, pp. 45 – 47", "popescu consent", "45-47"],
    ["popescu consent pp. 45\u201447", "popescu consent", "45-47"],
    ["popescu consent pp. 45\u201147", "popescu consent", "45-47"],
    ["popescu consent pp. 45\u221247", "popescu consent", "45-47"],
    ["popescu Pag. 45", "popescu", "45"],
    ["popescu Pagina 45", "popescu", "45"],
    ["popescu 2018 pag 12", "popescu 2018", "12"],
    ["popescu (2018) p. 12, 15-17", "popescu (2018)", "12, 15-17"],
    ["popescu page 7", "popescu", "7"],
    ["popescu pagina 7a", "popescu", "7a"],
    ["10.1136/bmj.n71 p. 3", "10.1136/bmj.n71", "3"],
    ["supplement p. S12", "supplement", "S12"],
    ["popescu p. e123", "popescu", "e123"],
    ["popescu pp. 2019-2025", "popescu", "2019-2025"],
    ["popescu pag. 2019", "popescu", "2019"],
    ["page 2021 p. 45", "page 2021", "45"],
    ["braf p.V600E p. 7", "braf p.V600E", "7"],
  ])("%s", (text, query, locator) => {
    expect(splitLocator(text)).toMatchObject({ query, locator });
  });

  it.each([
    "mutant p53", "mutant p 53", "vitamin p 3", "covid 19", "popescu 2018", "p. 45", "popescu p.", "popescu p. x",
    "prisma page 2021", "prisma Page 2021", "prisma page 2021a", "Marinescu P. 2019", "marinescu p. 2019", "Marinescu P. 45",
    "page 2019-2021", "prisma page 2019-2021", "popescu pp. 45-47, 2019",
    "melanoma BRAF p.V600E", "melanoma braf p.v600e", "BRAF p. V600E", "KRAS p.G12C", "KRAS p.G12", "AKT p.S473", "SNCA p.E46K", "SNCA p. E46K", "TP53 p.R175H", "TP53 p.Arg175His",
    "top 45", "step. 45", "10.1234/p.45", "homepage 12",
    "Popescu A. Consent. Law Med 2018;3(2):45. pp. 45-47", "Popescu, Consent, vol. 3, pp. 45-47", "Law Med 3(2), pp. 45-52",
  ])("not in %s", text => expect(splitLocator(text)).toBeNull());
});

describe("a page in pasted text", () => {
  it.each([
    "10.1136/bmj.n71 p. 3", "https://doi.org/10.1136/bmj.n71 pp. 3-5", "doi:10.1136/bmj.n71 p. 3", "PMID 21376230 p. 4", "21376230 p. 4", "PMC7654321 p. 4", "PMCID: PMC7654321 p. 4", "9783161484100 p. 45", "978-3-16-148410-0 p. 45",
    "ISBN 978-3-16-148410-0 p. 45", "ISBN-13: 978-3-16-148410-0 p. 45", "978 3 16 148410 0, pag. 45", "3-16-148410-X p. 45", "popescu consent Pag. 45", "popescu consent Pagina 45", "popescu consent p. 45", "popescu consent pag. 45",
  ])("is one to cite in %s", text => expect(pastedReference(text)).toBeNull());

  it.each([
    "Pop, Alpha, Journal, pp. 45-52", "Pop A. Alpha. Springer, Cham, pp. 45-67.", "Pop Alpha Journal pp 45-52", "Pop A (2018) Alpha p. 45", "Pop Alpha 2018 p. 45",
    "9783161484101 p. 45", "Pop, Alpha, ISBN 978-3-16-148410-0, p. 45",
    "Pop A. Alpha. https://doi.org/10.1136/bmj.n71 p. 3", "Alpha",
  ])("is of the article in %s", text => expect(pastedReference(text)).toBe(text));

  it("is known again after an edit, and is not another page", () => {
    const pasted = "Pop A. Alpha. Springer, Cham, pp. 45-67.";
    expect(comesFrom(pasted, "pp. 45-67")).toBe(true);
    for (const typed of ["p. 45", "pp. 45", "pp. 45-6", "p. 47"]) expect(comesFrom(pasted, typed)).toBe(false);
  });
});
