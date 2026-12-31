/**
 * Pairs of records as the sources give them, labelled by what they stand for:
 * same = one work, two cards are a duplicate; different = never one card;
 * doubt = the records alone do not say, so one card is fine only if it is marked as conflicting.
 * The works are invented, their shapes are those of the clients in src/modules/api.
 */
import type { PaperResult } from "../../src/modules/api/types";

export type Label = "same" | "different" | "doubt";
export type Pair = [note: string, label: Label, a: PaperResult, b: PaperResult];

const STRUCTURED = ["Zotero", "CrossRef", "PubMed", "EuropePMC"];
let n = 0;

/** `people`: "Ionescu, Dan; Pop, Ana"; the name of a body has no comma */
export function record(source: string, title: string, people: string, year: number, more: Record<string, any> = {}): PaperResult {
  const authors = people.split(";").map(s => s.trim()).filter(Boolean).map((person) => {
    const [last, first = ""] = person.split(",").map(s => s.trim());
    const initials = source === "PubMed" || source === "EuropePMC";
    const given = initials ? first.split(/[\s-]+/).map(w => w[0]).join("") : first;
    if (!STRUCTURED.includes(source)) return { name: [first, last].filter(Boolean).join(" ") };
    if (!first) return { name: last, lastName: last, isCorporate: true };
    return { name: source === "CrossRef" ? `${last}, ${given}` : initials ? `${last} ${given}` : `${given} ${last}`, lastName: last, firstName: given };
  });
  const type = source === "Zotero" ? { itemType: "journalArticle", _zoteroItemId: 1000 + n }
    : ["OpenLibrary", "LoC"].includes(source) ? { itemType: "book" }
    : more.itemType ? {} : { statedType: "journalArticle" };
  return { id: `${source}:${++n}`, title, authors, year, isOpenAccess: false, sources: [source], ...type, ...more } as PaperResult;
}
const [Z, CR, PM, EP, OA, DO, OL, LC, BC, AI, DC] = ["Zotero", "CrossRef", "PubMed", "EuropePMC", "OpenAlex", "DOAJ",
  "OpenLibrary", "LoC", "BCUB", "OpenAIRE", "DataCite"].map(source =>
  (title: string, people: string, year: number, more?: Record<string, any>) => record(source, title, people, year, more));

const HIP = "Outcomes of hip fracture surgery in older adults: a prospective cohort study";
const hip = "Ionescu, Dan; Pop, Ana Maria; Georgescu, Radu";
const J = { journal: "Injury", volume: "52", issue: "3", pages: "412-419" };
const RO = "Aspecte medico-legale ale traumatismelor cranio-cerebrale la vârstnici";
const RO_ASCII = "Aspecte medico-legale ale traumatismelor cranio-cerebrale la varstnici";
const ro = "Ștefănescu, Ioana; Țurcanu, Mihai";
const RJ = { journal: "Revista Română de Medicină Legală" };
const book = { itemType: "book", journal: "Editura Medicală", publisher: "Editura Medicală" };
const crc = { itemType: "book", journal: "CRC Press", publisher: "CRC Press" };
const chapter = { itemType: "bookSection" }, thesis = { itemType: "thesis" }, report = { itemType: "report" };
const dataset = { itemType: "dataset", publisher: "Zenodo" }, preprint = { itemType: "preprint" };
const talk = { itemType: "conferencePaper" };
const LONG = "Comparative analysis of autopsy rates and causes of sudden unexpected death in young adults from rural and urban areas of ";

export const PAIRS: Pair[] = [
  // ── One DOI, written in different ways ──
  ["DOI in capitals", "same", Z(HIP, hip, 2021, { ...J, doi: "10.1016/J.INJURY.2021.01.012" }), CR(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" })],
  ["library DOI as a link", "same", Z(HIP, hip, 2021, { ...J, doi: "https://doi.org/10.1016/j.injury.2021.01.012" }), CR(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" })],
  ["library DOI as an old link", "same", Z(HIP, hip, 2021, { doi: "http://dx.doi.org/10.1016/j.injury.2021.01.012" }), PM(HIP, hip, 2021, { doi: "10.1016/j.injury.2021.01.012" })],
  ["library DOI with its label", "same", Z(HIP, hip, 2021, { doi: "doi:10.1016/j.injury.2021.01.012" }), OA(HIP, hip, 2021, { doi: "10.1016/j.injury.2021.01.012" })],
  ["one DOI, years one apart", "same", Z(HIP, hip, 2020, { doi: "10.1016/j.injury.2021.01.012" }), CR(HIP, hip, 2021, { altYears: [2020], doi: "10.1016/j.injury.2021.01.012" })],
  ["one DOI, translated title", "same", Z(RO, ro, 2018, { ...RJ, doi: "10.4323/rjlm.2018.101" }), CR("Forensic aspects of craniocerebral trauma in the elderly", ro, 2018, { doi: "10.4323/rjlm.2018.101" })],
  ["one DOI, bracketed translation", "same", PM("[Forensic aspects of craniocerebral trauma in the elderly].", ro, 2018, { doi: "10.4323/rjlm.2018.101" }), CR(RO, ro, 2018, { doi: "10.4323/rjlm.2018.101" })],
  ["one DOI, subtitle on one side", "same", Z("Outcomes of hip fracture surgery in older adults", hip, 2021, { doi: "10.1016/j.injury.2021.01.012" }), CR(HIP, hip, 2021, { doi: "10.1016/j.injury.2021.01.012" })],
  ["one DOI, markup", "same", CR("Postmortem CO<sub>2</sub> levels in decomposed bodies", hip, 2019, { doi: "10.1007/s00414-019-1" }), PM("Postmortem CO2 levels in decomposed bodies.", hip, 2019, { doi: "10.1007/s00414-019-1" })],
  ["one thesis DOI", "same", DC("Bioethics of organ donation in Romania", "Marin, Elena", 2016, { ...thesis, doi: "10.17863/CAM.1234" }), AI("Bioethics of organ donation in Romania", "Marin, Elena", 2016, { ...thesis, doi: "10.17863/cam.1234" })],
  ["one dataset DOI", "same", DC("Autopsy records 2010-2020", "Marin, Elena", 2021, { ...dataset, doi: "10.5281/zenodo.4500001" }), AI("Autopsy records 2010-2020", "Marin, Elena", 2021, { ...dataset, doi: "10.5281/ZENODO.4500001" })],
  ["one preprint DOI", "same", CR("Estimating time since death from potassium", "Lee, Min", 2022, { ...preprint, doi: "10.1101/2022.03.01.482500" }), EP("Estimating time since death from potassium", "Lee, Min", 2022, { statedType: "preprint", doi: "10.1101/2022.03.01.482500" })],
  ["one book DOI, online year earlier", "same", Z("Forensic Entomology", "Byrd, Jason; Tomberlin, Jeffery", 2020, { ...crc, doi: "10.4324/9781351163767" }), CR("Forensic Entomology", "Byrd, Jason; Tomberlin, Jeffery", 2019, { ...crc, doi: "10.4324/9781351163767" })],

  // ── The DOI is on one side only ──
  ["library without DOI, CrossRef", "same", Z(HIP, hip, 2021, J), CR(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" })],
  ["library without DOI, PubMed full stop", "same", Z(HIP, hip, 2021, J), PM(HIP + ".", hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012", pmid: "33516500" })],
  ["library without DOI or journal", "same", Z(HIP, hip, 2021), OA(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" })],
  ["library without DOI, year before print", "same", Z(HIP, hip, 2020, { journal: "Injury" }), CR(HIP, hip, 2021, { ...J, altYears: [2020], doi: "10.1016/j.injury.2021.01.012" })],
  ["library without DOI, year one more", "same", Z(HIP, hip, 2022, { journal: "Injury" }), CR(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" })],
  ["DOAJ without DOI", "same", CR(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" }), DO(HIP, hip, 2021, J)],
  ["OpenAIRE without DOI", "same", CR(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" }), AI(HIP, hip, 2021, { journal: "Injury" })],
  ["OpenAIRE without DOI or journal", "same", OA(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" }), AI(HIP, hip, 2021)],
  ["journal abbreviated in the library", "same", Z("Sudden cardiac death in young athletes", "Rossi, Marco", 2017, { journal: "N Engl J Med" }), CR("Sudden cardiac death in young athletes", "Rossi, Marco", 2017, { journal: "New England Journal of Medicine", doi: "10.1056/nejm1" })],
  ["Romanian title without diacritics", "same", Z(RO_ASCII, "Stefanescu, Ioana; Turcanu, Mihai", 2018, RJ), CR(RO, ro, 2018, { ...RJ, doi: "10.4323/rjlm.2018.101" })],
  ["Romanian title with cedillas", "same", Z("Evaluarea leziunilor traumatice în context judiciar și asistența victimelor", ro, 2014, RJ), DO("Evaluarea leziunilor traumatice în context judiciar şi asistenţa victimelor", "Ştefănescu, Ioana; Ţurcanu, Mihai", 2014, { ...RJ, doi: "10.4323/rjlm.2014.55" })],
  ["title in capitals", "same", Z(RO.toUpperCase(), ro, 2018, RJ), OA(RO, ro, 2018, { ...RJ, doi: "10.4323/rjlm.2018.101" })],
  ["first and last names swapped", "same", Z(HIP, "Dan, Ionescu; Ana, Pop", 2021, J), CR(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" })],
  ["authors in another order", "same", Z(HIP, "Georgescu, Radu; Ionescu, Dan; Pop, Ana Maria", 2021, J), CR(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" })],
  ["only the first author in the library", "same", Z(HIP, "Ionescu, D", 2021, J), CR(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" })],
  ["no authors in the library", "same", Z(HIP, "", 2021, J), CR(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" })],
  ["quotes and dashes", "same", Z("“Virtual autopsy” – myth or reality?", "Weber, Karl", 2012, { journal: "Forensic Science International" }), CR("\"Virtual autopsy\" - myth or reality?", "Weber, Karl", 2012, { journal: "Forensic Science International", doi: "10.1016/j.forsciint.2012.1" })],
  ["markup without DOI", "same", Z("Effects of CO2 on Drosophila melanogaster recovery", "Weber, Karl", 2012), CR("Effects of CO<sub>2</sub> on <i>Drosophila melanogaster</i> recovery", "Weber, Karl", 2012, { doi: "10.1242/jeb.1" })],
  ["thesis in OpenAIRE and the library", "same", Z("Răspunderea medicală în sistemul românesc de sănătate", "Marin, Elena", 2015, { ...thesis, publisher: "Universitatea din București" }), AI("Răspunderea medicală în sistemul românesc de sănătate", "Marin, Elena", 2015, { ...thesis, doi: "10.17613/abcd" })],
  ["report with a DOI online", "same", Z("Global status report on alcohol and health 2018", "World Health Organization", 2018, report), CR("Global status report on alcohol and health 2018", "World Health Organization", 2018, { ...report, doi: "10.30875/who2018" })],
  ["preprint saved without DOI", "same", Z("Estimating time since death from potassium", "Lee, Min", 2022, preprint), CR("Estimating time since death from potassium", "Lee, Min", 2022, { ...preprint, doi: "10.1101/2022.03.01.482500" })],
  ["conference paper", "same", Z("Deep learning for wound image segmentation", "Lee, Min; Kim, Soo", 2019, talk), CR("Deep Learning for Wound Image Segmentation", "Lee, Min; Kim, Soo", 2019, { ...talk, doi: "10.1109/icip.2019.1" })],
  ["chapter", "same", Z("Asphyxial deaths", "Saukko, Pekka", 2015, { ...chapter, journal: "Knight's Forensic Pathology" }), CR("Asphyxial Deaths", "Saukko, Pekka", 2015, { ...chapter, journal: "Knight's Forensic Pathology", doi: "10.1201/b13266-15" })],
  ["dataset without DOI in the library", "same", Z("Autopsy records of the county hospital, anonymised", "Marin, Elena", 2021, { itemType: "dataset" }), DC("Autopsy records of the county hospital, anonymised", "Marin, Elena", 2021, { ...dataset, doi: "10.5281/zenodo.4500001" })],
  ["PMID on both sides, DOI on one", "same", Z(HIP, hip, 2021, { pmid: "33516500" }), CR(HIP, hip, 2021, { pmid: "33516500", doi: "10.1016/j.injury.2021.01.012" })],
  ["one PMID, translated title", "same", Z(RO, ro, 2018, { ...RJ, pmid: "30123456" }), PM("[Forensic aspects of craniocerebral trauma in the elderly].", ro, 2018, { pmid: "30123456", doi: "10.4323/rjlm.2018.101" })],
  ["one PMID, no subtitle", "same", Z("Outcomes of hip fracture surgery in older adults", hip, 2021, { pmid: "33516500" }), PM(HIP, hip, 2021, { pmid: "33516500", doi: "10.1016/j.injury.2021.01.012" })],
  ["subtitle in the library only, no identifier", "same", Z(HIP, hip, 2021, J), OA("Outcomes of hip fracture surgery in older adults", hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" })],
  ["typing mistake in the library", "same", Z("Outcomes of hip fracture surgey in older adults: a prospective cohort study", hip, 2021, J), CR(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" })],
  ["translated title, no identifier in the library", "same", Z(RO, ro, 2018, RJ), CR("Forensic aspects of craniocerebral trauma in the elderly", ro, 2018, { doi: "10.4323/rjlm.2018.101" })],
  ["hyphen in one title", "same", Z("Post-mortem interval estimation by vitreous potassium", "Lee, Min", 2016), CR("Postmortem interval estimation by vitreous potassium", "Lee, Min", 2016, { doi: "10.1016/j.forsciint.2016.2" })],
  ["ampersand", "same", Z("Ethics & law in transplantation medicine", "Marin, Elena", 2016), CR("Ethics and law in transplantation medicine", "Marin, Elena", 2016, { doi: "10.1136/medethics-2016-1" })],
  ["British and American spelling", "same", Z("Paediatric tumours: a review of autopsy findings", "Lee, Min", 2016), PM("Pediatric tumors: a review of autopsy findings.", "Lee, Min", 2016, { doi: "10.1016/j.forsciint.2016.3" })],

  // ── No DOI on either side ──
  ["case only", "same", PM("Blood biomarkers for traumatic brain injury.", "Smith, John", 2015, { pmid: "25000001" }), DO("Blood Biomarkers for Traumatic Brain Injury", "Smith, John", 2015)],
  ["short title, same author and year", "same", Z("Autopsy", "Burton, Julian", 2007, { journal: "BMJ" }), OA("Autopsy", "Burton, Julian", 2007, { journal: "BMJ" })],
  ["hyphen, no DOI", "same", Z("Post-mortem interval estimation by vitreous potassium in tropical climates", "Lee, Min", 2016), DO("Postmortem interval estimation by vitreous potassium in tropical climates", "Lee, Min", 2016)],
  ["typing mistake, no DOI", "same", Z("Long term psychological consequences of domestic violence in rural comunities of eastern Europe", hip, 2010), DO("Long term psychological consequences of domestic violence in rural communities of eastern Europe", hip, 2010)],
  ["ampersand, no DOI", "same", DO("Forensic & clinical aspects of elder abuse in long term care facilities", hip, 2010), OA("Forensic and clinical aspects of elder abuse in long term care facilities", hip, 2010)],
  ["book in the library and LoC", "same", Z("Medicină legală", "Beliș, Vladimir", 1992, { ...book, isbn: "973-39-0123-2" }), LC("Medicina legala", "Beliș, Vladimir", 1992, { journal: "Editura Medicală" })],
  ["book in the library and BCUB", "same", Z("Tratat de medicină legală", "Beliș, Vladimir", 1995, book), BC("Tratat de medicină legală", "Beliş, Vladimir", 1995, { itemType: "book" })],
  ["book, work year from Open Library", "same", Z("Crime and Punishment", "Dostoevsky, Fyodor", 2003, { itemType: "book", isbn: "9780140449136" }), OL("Crime and Punishment", "Dostoevsky, Fyodor", 1866, { yearOfWork: true })],
  ["book, one edition by ISBN-10 and ISBN-13", "same", Z("Crime and Punishment", "Dostoevsky, Fyodor", 2003, { itemType: "book", isbn: "0-14-044913-2" }), OL("Crime and Punishment", "Dostoevsky, Fyodor", 2003, { isbn: "9780140449136" })],
  ["book, one ISBN, subtitle on one side", "same", Z("Knight's Forensic Pathology", "Saukko, Pekka; Knight, Bernard", 2015, { ...crc, isbn: "978-0-340-97253-3" }), OL("Knight's Forensic Pathology: fourth edition", "Saukko, Pekka; Knight, Bernard", 2015, { isbn: "9780340972533" })],
  ["thesis, no DOI", "same", Z("Răspunderea medicală în sistemul românesc de sănătate", "Marin, Elena", 2015, thesis), AI("Răspunderea medicală în sistemul românesc de sănătate", "Marin, Elena", 2015, thesis)],
  ["report by a body", "same", Z("Violence against women: an EU-wide survey", "European Union Agency for Fundamental Rights", 2014, report), AI("Violence against women: an EU-wide survey", "European Union Agency for Fundamental Rights", 2014, report)],
  ["law cited with and without its title", "same", Z("Legea nr. 95/2006 privind reforma în domeniul sănătății", "", 2006, { itemType: "statute" }), record("RO-Lex", "Legea nr. 95/2006", "", 2006, { itemType: "statute" })],
  ["emergency ordinance", "same", Z("OUG nr. 57/2019 privind Codul administrativ", "", 2019, { itemType: "statute" }), record("RO-Lex", "Ordonanța de urgență nr. 57/2019 privind Codul administrativ", "", 2019, { itemType: "statute" })],
  ["Cyrillic title", "same", Z("Судебная медицина и право", "Иванов, Иван", 2011), DO("Судебная медицина и право", "Иванов, Иван", 2011)],
  ["Chinese title", "same", Z("法医学杂志中的死亡时间推断研究", "王, 伟", 2018), OA("法医学杂志中的死亡时间推断研究", "王, 伟", 2018, { doi: "10.12116/j.issn.1004-5619.2018.01.001" })],
  ["umlaut spelled out", "same", Z("Der plötzliche Tod aus natürlicher Ursache", "Müller, Hans", 2009, { journal: "Rechtsmedizin" }), CR("Der plötzliche Tod aus natürlicher Ursache", "Mueller, Hans", 2009, { journal: "Rechtsmedizin", doi: "10.1007/s00194-009-1" })],
  ["compound surname cut", "same", Z("Forensic odontology in mass disasters", "García, Luis", 2013), CR("Forensic odontology in mass disasters", "García Márquez, Luis", 2013, { doi: "10.1016/j.forsciint.2013.4" })],
  ["group author on one side", "same", Z("The PRISMA 2030 statement: an updated guideline", "PRISMA Group", 2021), CR("The PRISMA 2030 statement: an updated guideline", "PRISMA Group; Page, Matthew", 2021, { doi: "10.1136/bmj.n9971" })],
  ["year missing in the library", "same", Z(HIP, hip, 0, J), CR(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" })],
  ["two online records, one year apart, no DOI on one", "same", EP(HIP, hip, 2020, { ...J, pmid: "33516500" }), CR(HIP, hip, 2021, { ...J, altYears: [2020], doi: "10.1016/j.injury.2021.01.012" })],
  ["library DOI, PubMed record without one", "same", Z(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" }), PM(HIP + ".", hip, 2021, { ...J, pmid: "33516500" })],
  ["library DOI, journal on one side", "same", Z(RO, ro, 2018, { doi: "10.4323/rjlm.2018.101" }), DO(RO, ro, 2018, RJ)],
  ["library DOI, book catalogue", "same", Z("Forensic Entomology", "Byrd, Jason; Tomberlin, Jeffery", 2020, { ...crc, doi: "10.4324/9781351163767" }), OL("Forensic Entomology", "Byrd, Jason; Tomberlin, Jeffery", 2020)],
  ["two pages formats", "same", Z(HIP, hip, 2021, { ...J, pages: "412-9" }), CR(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" })],

  // ── Preprint and article ──
  ["preprint and article, two DOIs", "different", CR("Estimating time since death from potassium", "Lee, Min", 2022, { ...preprint, doi: "10.1101/2022.03.01.482500" }), CR("Estimating time since death from potassium", "Lee, Min", 2022, { journal: "Forensic Science International", doi: "10.1016/j.forsciint.2022.5" })],
  ["preprint in the library without DOI", "different", Z("Estimating time since death from potassium", "Lee, Min", 2022, preprint), CR("Estimating time since death from potassium", "Lee, Min", 2022, { journal: "Forensic Science International", doi: "10.1016/j.forsciint.2022.5" })],
  ["article in the library without DOI, preprint online", "different", Z("Estimating time since death from potassium", "Lee, Min", 2022, { journal: "Forensic Science International" }), CR("Estimating time since death from potassium", "Lee, Min", 2022, { ...preprint, doi: "10.1101/2022.03.01.482500" })],
  ["preprint known by its DOI only", "different", Z("Estimating time since death from potassium", "Lee, Min", 2022, { journal: "Forensic Science International" }), OA("Estimating time since death from potassium", "Lee, Min", 2022, { journal: "bioRxiv (Cold Spring Harbor Laboratory)", doi: "10.1101/2022.03.01.482500" })],
  ["Europe PMC preprint without DOI", "different", EP("Estimating time since death from potassium", "Lee, Min", 2022, { statedType: "preprint", journal: "" }), DO("Estimating time since death from potassium", "Lee, Min", 2022, { journal: "Forensic Science International" })],
  ["arXiv and proceedings", "different", OA("Deep learning for wound image segmentation", "Lee, Min; Kim, Soo", 2019, { ...preprint, doi: "10.48550/arxiv.1901.00001" }), CR("Deep Learning for Wound Image Segmentation", "Lee, Min; Kim, Soo", 2019, { ...talk, doi: "10.1109/icip.2019.1" })],
  ["OpenAIRE preprint, no DOI", "different", AI("Estimating time since death from potassium", "Lee, Min", 2021, preprint), CR("Estimating time since death from potassium", "Lee, Min", 2022, { journal: "Forensic Science International", doi: "10.1016/j.forsciint.2022.5" })],
  ["SSRN copy", "different", OA("Medical liability reform and defensive medicine", "Marin, Elena", 2019, { journal: "SSRN Electronic Journal", doi: "10.2139/ssrn.3300001" }), Z("Medical liability reform and defensive medicine", "Marin, Elena", 2020, { journal: "Health Policy" })],

  // ── Versions, data and code ──
  ["two Zenodo versions", "different", DC("Autopsy records 2010-2020", "Marin, Elena", 2021, { ...dataset, doi: "10.5281/zenodo.4500001" }), DC("Autopsy records 2010-2020", "Marin, Elena", 2021, { ...dataset, doi: "10.5281/zenodo.4500002" })],
  ["Zenodo versions named in the title", "different", DC("Autopsy records (v1.0)", "Marin, Elena", 2021, dataset), DC("Autopsy records (v2.0)", "Marin, Elena", 2021, dataset)],
  ["library copy without DOI, version in the title", "different", Z("Romanian forensic image collection, version 1", "Marin, Elena", 2021, { itemType: "dataset" }), DC("Romanian forensic image collection, version 2", "Marin, Elena", 2021, { ...dataset, doi: "10.5281/zenodo.4500009" })],
  ["dataset and its article", "different", DC(HIP, hip, 2021, { ...dataset, doi: "10.5281/zenodo.4600001" }), Z(HIP, hip, 2021, J)],
  ["dataset and its article, other repository", "different", DC(HIP, hip, 2021, { itemType: "dataset", publisher: "Dryad", doi: "10.5061/dryad.abc12" }), Z(HIP, hip, 2021, J)],
  ["dataset and article, no DOI at all", "different", AI(HIP, hip, 2021, { itemType: "dataset" }), DO(HIP, hip, 2021, J)],
  ["dataset, article without a journal", "different", AI(HIP, hip, 2021, { itemType: "dataset" }), Z(HIP, hip, 2021)],
  ["“Data from” an article", "different", DC("Data from: " + HIP, hip, 2021, { itemType: "dataset", publisher: "Dryad" }), Z(HIP, hip, 2021, J)],
  ["supplementary material on figshare", "different", DC("Additional file 1 of " + HIP, hip, 2021, { itemType: "dataset", publisher: "figshare" }), Z(HIP, hip, 2021, J)],
  ["software and its article", "different", DC("ForenStat: a toolbox for forensic statistics", "Kim, Soo", 2020, { itemType: "computerProgram", doi: "10.5281/zenodo.4700001" }), Z("ForenStat: a toolbox for forensic statistics", "Kim, Soo", 2020, { journal: "SoftwareX" })],
  ["presentation and article", "different", AI(HIP, hip, 2021, { itemType: "presentation" }), DO(HIP, hip, 2021, J)],

  // ── Notices, comments, replies ──
  ["erratum, library without DOI", "different", Z(HIP, hip, 2021, J), CR("Erratum to: " + HIP, hip, 2021, { journal: "Injury", doi: "10.1016/j.injury.2021.05.001" })],
  ["corrigendum with quotes", "different", Z(HIP, hip, 2021, J), DO(`Corrigendum to “${HIP}”`, hip, 2021, { journal: "Injury" })],
  ["correction without colon", "different", DO(LONG + "Romania", hip, 2015), DO("Correction to " + LONG + "Romania", hip, 2015)],
  ["retraction", "different", Z(HIP, hip, 2021, J), CR("Retraction: " + HIP, hip, 2021, { journal: "Injury", doi: "10.1016/j.injury.2021.06.001" })],
  ["comment", "different", Z(HIP, hip, 2021, J), DO("Comment on: " + HIP, "Weber, Karl; Ionescu, Dan", 2021, { journal: "Injury" })],
  ["reply", "different", DO("Reply to: " + HIP, hip, 2021, { journal: "Injury" }), DO(HIP, hip, 2021, J)],
  ["erratum in Romanian", "different", Z(RO, ro, 2018, RJ), DO("Erată: " + RO, ro, 2018, RJ)],
  ["letter in reply, title at the end", "different", DO("Letter to the editor regarding " + LONG + "Romania", hip, 2015), DO(LONG + "Romania", hip, 2015)],
  ["two errata of two articles", "different", DO("Erratum", "Ionescu, Dan", 2015, { journal: "Injury", pages: "10" }), DO("Erratum", "Ionescu, Dan", 2015, { journal: "Injury", pages: "310" })],

  // ── Books: chapters, editions, volumes ──
  ["chapter and book, one title", "different", Z("Forensic pathology", "Saukko, Pekka", 2015, crc), CR("Forensic pathology", "Saukko, Pekka", 2015, { ...chapter, journal: "Encyclopedia of Forensic Sciences", doi: "10.1016/b978-1" })],
  ["chapter and book, no DOI", "different", OL("Forensic pathology", "Saukko, Pekka", 2015), PM("Forensic pathology", "Saukko, Pekka", 2015, { ...chapter, journal: "StatPearls" })],
  ["two editions by year", "different", Z("Medicină legală", "Beliș, Vladimir", 1992, book), BC("Medicină legală", "Beliș, Vladimir", 2003, { itemType: "book" })],
  ["two editions by ISBN, years close", "different", Z("Forensic Pathology", "DiMaio, Vincent", 2001, { ...crc, isbn: "9780849300721" }), OL("Forensic Pathology", "DiMaio, Vincent", 2000, { isbn: "9780340972533" })],
  ["two editions named in the title", "different", OL("Forensic pathology: principles and practice for students, 2nd edition", "Dolinak, David", 2005), LC("Forensic pathology: principles and practice for students, 3rd edition", "Dolinak, David", 2005)],
  ["two editions, DOI on one", "different", Z("Forensic Entomology", "Byrd, Jason; Tomberlin, Jeffery", 2001, crc), CR("Forensic Entomology", "Byrd, Jason; Tomberlin, Jeffery", 2020, { ...crc, doi: "10.4324/9781351163767" })],
  ["volumes by field", "different", Z("Tratat de medicină legală", "Beliș, Vladimir", 1995, { ...book, volume: "1" }), BC("Tratat de medicină legală", "Beliș, Vladimir", 1995, { itemType: "book", volume: "Vol. 2" })],
  ["volumes in the title", "different", Z("Tratat de medicină legală, vol. 1", "Beliș, Vladimir", 1995, book), LC("Tratat de medicină legală, vol. 2", "Beliș, Vladimir", 1995)],
  ["volumes by name, one author", "different", Z("Handbook of forensic medicine: Toxicology", "Madea, Burkhard", 2014, { itemType: "book" }), LC("Handbook of forensic medicine: Pathology", "Madea, Burkhard", 2014)],
  ["volume and set", "different", Z("Handbook of forensic medicine", "Madea, Burkhard", 2014, { itemType: "book" }), LC("Handbook of forensic medicine. Volume 2, Pathology", "Madea, Burkhard", 2014)],
  ["book and study guide", "different", Z("Principles of biology", "Brooker, Robert", 2014, { itemType: "book" }), OL("Study guide for Principles of biology", "Brooker, Robert", 2014)],
  ["parts of a long title", "different", DO("Causes and circumstances of violent death in a large eastern European city over three decades, part I", hip, 2011), DO("Causes and circumstances of violent death in a large eastern European city over three decades, part II", hip, 2011)],
  ["long titles of two volumes, one author", "different", Z("Comprehensive clinical handbook of forensic medicine for medical students and young residents: bones", "Madea, Burkhard", 2014, { itemType: "book" }), OL("Comprehensive clinical handbook of forensic medicine for medical students and young residents: toxicology", "Madea, Burkhard", 2014)],
  ["long titles of two volumes, nobody named", "different", LC("Comprehensive clinical handbook of forensic medicine for medical students and young residents: bones", "", 2014), OL("Comprehensive clinical handbook of forensic medicine for medical students and young residents: toxicology", "", 2014)],
  ["two chapters “Conclusions” of two books", "different", CR("Conclusions", "Marin, Elena", 2016, { ...chapter, journal: "Bioethics today" }), PM("Conclusions", "Marin, Elena", 2016, { ...chapter, journal: "Law and medicine" })],
  ["chapters of one title in two books", "different", Z("Asphyxial deaths", "Saukko, Pekka", 2015, { ...chapter, journal: "Knight's Forensic Pathology" }), CR("Asphyxial Deaths", "Saukko, Pekka", 2016, { ...chapter, journal: "Handbook of Forensic Medicine", doi: "10.1002/b1" })],

  // ── One title, two kinds of work ──
  ["report and article", "different", Z("Alcohol and injury in emergency departments", "Marin, Elena", 2018, report), CR("Alcohol and injury in emergency departments", "Marin, Elena", 2018, { journal: "Addiction", doi: "10.1111/add.1" })],
  ["report and article, neither with a journal", "different", AI("Alcohol and injury in emergency departments", "Marin, Elena", 2018, report), OA("Alcohol and injury in emergency departments", "Marin, Elena", 2018)],
  ["thesis and article", "different", Z("Forensic identification by dental records", "Marin, Elena", 2018, thesis), CR("Forensic identification by dental records", "Marin, Elena", 2018, { journal: "Forensic Science International", doi: "10.1016/j.forsciint.2018.9" })],
  ["thesis and article, no DOI", "different", AI("Forensic identification by dental records", "Marin, Elena", 2018, thesis), DO("Forensic identification by dental records", "Marin, Elena", 2019, RJ)],
  ["thesis and book", "different", Z("Răspunderea medicală", "Marin, Elena", 2015, thesis), LC("Răspunderea medicală", "Marin, Elena", 2016)],
  ["conference paper and article", "different", Z("Deep learning for wound image segmentation", "Lee, Min; Kim, Soo", 2019, talk), CR("Deep learning for wound image segmentation", "Lee, Min; Kim, Soo", 2020, { journal: "Medical Image Analysis", doi: "10.1016/j.media.2020.1" })],
  ["conference paper and article, no DOI", "different", OA("Deep learning for wound image segmentation", "Lee, Min; Kim, Soo", 2019, talk), DO("Deep learning for wound image segmentation", "Lee, Min; Kim, Soo", 2020, { journal: "Medical Image Analysis" })],
  ["guideline in two journals", "different", CR("The PRISMA 2030 statement: an updated guideline", "Page, Matthew", 2021, { journal: "BMJ", doi: "10.1136/bmj.n9971" }), CR("The PRISMA 2030 statement: an updated guideline", "Page, Matthew", 2021, { journal: "PLOS Medicine", doi: "10.1371/journal.pmed.9903583" })],
  ["guideline in two journals, no DOI on one", "different", Z("The PRISMA 2030 statement: an updated guideline", "Page, Matthew", 2021, { journal: "BMJ" }), CR("The PRISMA 2030 statement: an updated guideline", "Page, Matthew", 2021, { journal: "PLOS Medicine", doi: "10.1371/journal.pmed.9903583" })],
  ["guideline in two journals, no DOI at all", "different", Z("The PRISMA 2030 statement: an updated guideline", "Page, Matthew", 2021, { journal: "BMJ" }), DO("The PRISMA 2030 statement: an updated guideline", "Page, Matthew", 2021, { journal: "PLOS Medicine" })],
  ["newspaper and journal article", "different", Z("Who owns the dead?", "Marin, Elena", 2017, { itemType: "newspaperArticle", journal: "The Guardian" }), OA("Who owns the dead?", "Marin, Elena", 2017, { journal: "Bioethics" })],

  // ── Titles that look alike ──
  ["annual reports", "different", Z("Activity report of the national network of forensic medicine institutes for the year 2019", "Institutul Național de Medicină Legală", 2020, report), AI("Activity report of the national network of forensic medicine institutes for the year 2020", "Institutul Național de Medicină Legală", 2021, report)],
  ["annual reports, one year of publication", "different", AI("Trends in drug related deaths recorded by the national forensic network in 2018", hip, 2020, report), AI("Trends in drug related deaths recorded by the national forensic network in 2019", hip, 2020, report)],
  ["annual title without the year", "different", Z("European drug report", "EMCDDA", 2018, report), AI("European drug report", "EMCDDA", 2021, report)],
  ["annual title, consecutive years", "different", Z("European drug report", "EMCDDA", 2020, report), AI("European drug report", "EMCDDA", 2021, report)],
  ["two countries", "different", DO(LONG + "Romania", hip, 2015), DO(LONG + "Bulgaria", hip, 2015)],
  ["two countries, library item", "different", Z(LONG + "Romania", hip, 2015), DO(LONG + "Bulgaria", hip, 2015)],
  ["men and women", "different", DO("Risk factors for completed suicide among elderly men admitted to emergency psychiatric care in Bucharest", hip, 2015), OA("Risk factors for completed suicide among elderly women admitted to emergency psychiatric care in Bucharest", hip, 2015)],
  ["a population added at the end", "different", DO("Prevalence and patterns of injuries found at the forensic examination of victims of assault", hip, 2015), OA("Prevalence and patterns of injuries found at the forensic examination of victims of assault under detention", hip, 2015)],
  ["negated", "different", DO("Early surgery does improve survival after severe traumatic brain injury in elderly patients", hip, 2015), DO("Early surgery does not improve survival after severe traumatic brain injury in elderly patients", hip, 2015)],
  ["protocol and results", "different", CR("Early hip surgery trial: study protocol", hip, 2017, { journal: "Trials", doi: "10.1186/s13063-1" }), Z("Early hip surgery trial", hip, 2019, { journal: "Lancet" })],
  ["same long title five years later", "different", DO("Causes of sudden death in a forensic autopsy series", hip, 2010), OA("Causes of sudden death in a forensic autopsy series", hip, 2015)],
  ["same title, other journal, next year", "different", DO("Causes of sudden death in a forensic autopsy series", hip, 2010, { journal: "Injury" }), OA("Causes of sudden death in a forensic autopsy series", hip, 2011, { journal: "Medicine, Science and the Law" })],
  ["same title in one journal, other volume and pages", "different", DO("Causes of sudden death in a forensic autopsy series", hip, 2010, { ...J, volume: "41", pages: "10-15" }), OA("Causes of sudden death in a forensic autopsy series", hip, 2011, { ...J, volume: "42", pages: "210-219" })],
  ["short title, other people", "different", Z("Autopsy", "Burton, Julian", 2007, { journal: "BMJ" }), OA("Autopsy", "Weber, Karl", 2007, { journal: "BMJ" })],
  ["short title, other people, DOI on one", "different", Z("Medicină legală", "Beliș, Vladimir", 1992, book), CR("Medicina legala", "Dragomirescu, Virgil", 1992, { ...book, doi: "10.1000/ml.1" })],
  ["editorials of one author", "different", DO("Editorial", "Marin, Elena", 2016, { ...RJ, volume: "24", pages: "1-2" }), DO("Editorial", "Marin, Elena", 2016, { ...RJ, volume: "24", pages: "81-82" })],
  ["editorials, DOI on one", "different", Z("Editorial", "Marin, Elena", 2016, { ...RJ, issue: "1" }), CR("Editorial", "Marin, Elena", 2016, { ...RJ, issue: "4", doi: "10.4323/rjlm.2016.1" })],
  ["“Introduction” by nobody", "different", Z("Introduction", "", 2016), CR("Introduction", "Marin, Elena", 2016, { doi: "10.1000/intro.1" })],
  ["same surname, other given name", "different", Z("Medical ethics", "Pop, Ion", 2012, { itemType: "book" }), LC("Medical ethics", "Pop, Vasile", 2012)],
  ["two PMIDs", "different", PM("Causes of sudden death in a forensic autopsy series", hip, 2010, { pmid: "20000001" }), Z("Causes of sudden death in a forensic autopsy series", hip, 2010, { pmid: "20000002" })],
  ["two DOIs, one title", "different", Z("Forensic odontology", "García, Luis", 2013, { doi: "10.1016/a.1" }), CR("Forensic odontology", "García, Luis", 2013, { doi: "10.1016/a.2" })],
  ["two items of the library", "different", Z(HIP, hip, 2021, J), Z(HIP, hip, 2021, J)],
  ["a common name and a generic title", "different", DO("Case report", "Wang, Li", 2019, { journal: "Medicine" }), DO("Case report", "Wang, Li", 2019, { journal: "Cureus" })],
  ["law and its article", "different", Z("Legea nr. 95/2006 privind reforma în domeniul sănătății", "", 2006, { itemType: "statute" }), DO("Reforma în domeniul sănătății", "Marin, Elena", 2006)],
  ["law and ordinance with one number", "different", Z("Legea nr. 46/2003", "", 2003, { itemType: "statute" }), record("RO-Lex", "OUG nr. 46/2003", "", 2003, { itemType: "statute" })],
  ["laws of two years", "different", Z("Legea nr. 95/2006", "", 2006, { itemType: "statute" }), record("RO-Lex", "Legea nr. 95/2009", "", 2009, { itemType: "statute" })],
  ["two judgments of one applicant", "different", Z("Case of Popescu v. Romania (No. 1)", "", 2007, { itemType: "case" }), record("ECHR", "Case of Popescu v. Romania (No. 2)", "", 2007, { itemType: "case" })],
  ["one case name, two applications", "different", record("ECHR", "CASE OF IONESCU v. ROMANIA", "", 2010, { itemType: "case", caseNumber: "36659/04" }), record("ECHR", "CASE OF IONESCU v. ROMANIA", "", 2010, { itemType: "case", caseNumber: "49234/99" })],

  // ── The records do not say ──
  ["one DOI, two works", "doubt", Z("Bone density of saints", "Local, Ana", 2015, { doi: "10.5555/trans" }), CR("Liver weights of sinners in rural hospitals", "Online, Dan", 2015, { doi: "10.5555/trans" })],
  ["one DOI, two works, shared surname", "doubt", Z("Bone density of saints", "Wang, Li; Local, Ana", 2015, { doi: "10.5555/trans" }), CR("Annual report on liver weights 2015", "Wang, Hui", 2019, { doi: "10.5555/trans" })],
  ["one DOI, two works, OpenAlex names", "doubt", Z("Bone density of saints", "Local, Ana", 2015, { doi: "10.5555/trans" }), OA("Liver weights of sinners in rural hospitals", "Online, Dan", 2015, { doi: "10.5555/trans" })],
  ["dataset and a record of unknown kind", "doubt", DC(HIP, hip, 2021, { itemType: "dataset", publisher: "Dryad", doi: "10.5061/dryad.abc12" }), AI(HIP, hip, 2021, { statedType: undefined })],
  ["next year, no journal on either side", "doubt", DO("Causes of sudden death in a forensic autopsy series", hip, 2010), OA("Causes of sudden death in a forensic autopsy series", hip, 2011)],
  ["one DOI, erratum and article", "doubt", Z(HIP, hip, 2021, { doi: "10.1016/j.injury.2021.01.012" }), CR("Erratum to: " + HIP, hip, 2021, { doi: "10.1016/j.injury.2021.01.012" })],
  ["one DOI, book and chapter", "doubt", Z("Forensic pathology", "Saukko, Pekka", 2015, { ...crc, doi: "10.1201/b13266" }), CR("Asphyxia", "Saukko, Pekka", 2015, { ...chapter, doi: "10.1201/b13266" })],
  ["one PMID, two works", "doubt", Z("Bone density of saints", "Local, Ana", 2015, { pmid: "26000001" }), PM("Liver weights of sinners in rural hospitals", "Online, Dan", 2015, { pmid: "26000001" })],
  ["short title, no year, one author", "doubt", Z("Autopsy", "Burton, Julian", 0), OA("Autopsy", "Burton, Julian", 2007, { journal: "BMJ", doi: "10.1136/bmj.1" })],
  ["short title, nobody named", "doubt", Z("Medicină legală", "", 1992, { itemType: "book" }), LC("Medicină legală", "Beliș, Vladimir", 1992)],
  ["book, publisher spelled otherwise, next year", "doubt", Z("Medicină legală", "Beliș, Vladimir", 1992, book), LC("Medicină legală", "Beliș, Vladimir", 1993, { journal: "Ed. Medicală" })],
  ["same title, two years apart", "doubt", DO("Medical liability in emergency care", "Marin, Elena", 2016), OA("Medical liability in emergency care", "Marin, Elena", 2018)],
  ["library item of unknown kind and a preprint", "doubt", Z("Estimating time since death from potassium", "Lee, Min", 2022, { itemType: "document" }), CR("Estimating time since death from potassium", "Lee, Min", 2022, { ...preprint, doi: "10.1101/2022.03.01.482500" })],
  ["report filed as a book", "doubt", Z("Violence against women: an EU-wide survey", "European Union Agency for Fundamental Rights", 2014, { itemType: "book" }), AI("Violence against women: an EU-wide survey", "European Union Agency for Fundamental Rights", 2014, report)],
  ["web page of an article", "doubt", Z("Sudden cardiac death in young athletes", "Rossi, Marco", 2017, { itemType: "webpage" }), CR("Sudden cardiac death in young athletes", "Rossi, Marco", 2017, { journal: "Lancet", doi: "10.1016/s0140-1" })],
  ["volume on one side only", "doubt", Z("Tratat de medicină legală", "Beliș, Vladimir", 1995, { ...book, volume: "2" }), LC("Tratat de medicină legală", "Beliș, Vladimir", 1995)],
  ["surname and an initial that fits", "doubt", Z("Medical ethics", "Pop, I", 2012, { itemType: "book" }), LC("Medical ethics", "Pop, Ion", 2012)],
  ["four words, nobody named on either side", "doubt", Z("Forensic medicine in Europe", "", 2008), OA("Forensic medicine in Europe", "", 2008, { doi: "10.1000/fme" })],
  ["law without its year", "doubt", Z("Legea nr. 46 privind drepturile pacientului", "", 0, { itemType: "statute" }), record("RO-Lex", "Legea nr. 46/2003", "", 2003, { itemType: "statute" })],
];

/** Three or more records at once; `works`: how many cards there should be */
export const GROUPS: Array<[note: string, works: number, papers: PaperResult[]]> = [
  ["library without DOI, preprint and article online", 2, [
    Z("Estimating time since death from potassium", "Lee, Min", 2022, { journal: "Forensic Science International" }),
    CR("Estimating time since death from potassium", "Lee, Min", 2022, { ...preprint, doi: "10.1101/2022.03.01.482500" }),
    CR("Estimating time since death from potassium", "Lee, Min", 2022, { journal: "Forensic Science International", doi: "10.1016/j.forsciint.2022.5" })]],
  ["library without journal, statement in two journals", 3, [
    Z("The PRISMA 2030 statement: an updated guideline", "Page, Matthew", 2021),
    CR("The PRISMA 2030 statement: an updated guideline", "Page, Matthew", 2021, { journal: "BMJ", doi: "10.1136/bmj.n9971" }),
    CR("The PRISMA 2030 statement: an updated guideline", "Page, Matthew", 2021, { journal: "PLOS Medicine", doi: "10.1371/journal.pmed.9903583" })]],
  ["one article in five sources", 1, [
    Z(HIP, hip, 2021, J), PM(HIP + ".", hip, 2021, { ...J, pmid: "33516500" }), CR(HIP, hip, 2021, { ...J, doi: "10.1016/J.INJURY.2021.01.012" }),
    DO(HIP, hip, 2021, J), AI(HIP, hip, 2021, { doi: "10.1016/j.injury.2021.01.012" })]],
  ["article, dataset, two versions", 3, [
    Z(HIP, hip, 2021, J), CR(HIP, hip, 2021, { ...J, doi: "10.1016/j.injury.2021.01.012" }),
    DC(HIP, hip, 2021, { ...dataset, doi: "10.5281/zenodo.4600001" }), DC(HIP, hip, 2021, { ...dataset, doi: "10.5281/zenodo.4600002" })]],
  ["two library copies of one article", 2, [
    Z(HIP, hip, 2021, J), Z(HIP, hip, 2021, J), DO(HIP, hip, 2021, J)]],
];
