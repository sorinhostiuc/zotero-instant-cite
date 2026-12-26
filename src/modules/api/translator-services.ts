/**
 * What reading a web page may contact besides the page itself.
 */
import type { Need } from "../source-consent";

/** Sources whose own web pages are a way of contacting them. */
const PAGE_OWNERS: Array<[RegExp, string]> = [
  [/(^|\.)(ncbi\.nlm\.nih\.gov|pubmed\.gov)$/, "PubMed"],
  [/(^|\.)(doi\.org|crossref\.org)$/, "CrossRef"],
  [/(^|\.)openalex\.org$/, "OpenAlex"],
];

export function serviceOfPage(url: string): string | undefined {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return undefined;
  }
  return PAGE_OWNERS.find(([pattern]) => pattern.test(host))?.[1];
}

/*
 * Web translators that contact one of those services, or the library
 * catalogues, on another site's page (or that page's own service). Made by a
 * static scan of every web translator shipped with Zotero 7 and 10 in
 * December 2026: addresses of the sources in the code, then loadTranslator
 * ("search") and setTranslator of an identifier lookup, followed into the web
 * translators that call them. Calls built at run time are not seen by such a
 * scan; repeat it when Zotero's translators change much.
 */

/** ISBN searches go to these whichever catalogue answers; Library of Congress is the one with a switch. */
const ISBN_LOOKUP: Need = {
  source: "LoC",
  why: "look up the ISBN on this page in library catalogues (Library of Congress, BnF, K10plus, GBV, LIBRIS, "
    + "WorldCat with web.archive.org, and the Polish, Brazilian and Spanish catalogues)",
};
const DOI_LOOKUP: Need = { source: "CrossRef", why: "look up the DOI on this page (CrossRef and doi.org)" };
const PMID_LOOKUP: Need = { source: "PubMed", why: "fetch the record from PubMed" };

const COINS = "05d07af9-105a-4572-99f6-a8e231c0daef";

const byId = (ids: string[], needs: Need[]): Array<[string, Need[]]> => ids.map(id => [id, needs]);

const TRANSLATOR_NEEDS = new Map<string, Need[]>([
  ...byId([
    "c159dcfe-8a53-4301-a499-30f6549c340d", // DOI
    "212ffcc8-927c-4e84-a097-bd24fd4a44b6", // ACM Queue
    "57a00950-f0d1-4b41-b6ba-44ff0fc30289", // Google Scholar
    "276cb34c-6861-4de7-a11d-c2e46fb8af28", // Semantic Scholar
    "ecddda2e-4fc6-4aea-9f17-ef3b56d7377a", // arXiv.org
    "c73a4a8c-3ef1-4ec8-8229-7531ee384cc4", // Open WorldCat
    "d4e227c0-cebb-425a-ac8d-a6625c4bfdd2", // ASTIS
    "e1c104ef-9f4d-44fb-bf84-59b99ead7329", // Elicit
    "f76afa52-0524-440e-98ba-7c0c10a7b693", // National Academies Press
    "a1a5a46b-62e1-49ef-8874-ca07ada35c3a", // Transportation Research Board (through the one above)
    "2100cedb-0a7d-4166-ab97-5e84e516cd81", // OAPEN
    "88473358-39ab-4d08-9873-1ad72cc626c7", // Preprints.org
    "7d8e6337-3f52-4e8c-8915-95a2ec755b6c", // Publications Office of the EU
    "d6c6210a-297c-4b2c-8c43-48cb503cc49e", // Springer Link
    "d921155f-0186-1684-615c-ca57682ced9b", // JSTOR
  ], [DOI_LOOKUP]),
  ...byId([
    "3d0231ce-fd4b-478c-b1d3-840389e5b68c", // PubMed
    "27ee5b2c-2a5a-4afc-a0aa-d386642d4eed", // PubMed Central
    "70dc2609-d6fd-415a-822c-a2c04293cb5a", // UpToDate References
    "5e385e77-2f51-41b4-a29b-908e23d5d3e8", // NCBI Nucleotide
    "cee0cca2-e82a-4618-b6cf-16327970169d", // Gene Ontology
  ], [PMID_LOOKUP]),
  ...byId(["0722e1d4-3c3b-47b1-b8b2-1ed986030303"], [DOI_LOOKUP, PMID_LOOKUP]), // Climate Change and Human Health
  ...byId([
    "c3ecf413-ddd6-4d98-86e2-f63054bd2cc8", // Goodreads
    "96b9f483-c44d-5784-cdad-ce21b984fe01", // Amazon
  ], [ISBN_LOOKUP]),
  ...byId(["485cd5f3-9c36-473e-80a7-b36a9c367515"], [DOI_LOOKUP, ISBN_LOOKUP]), // LIVIVO
]);

/** These look up only what a COinS tag on the page leaves incomplete (no title or no author). */
const THROUGH_COINS = [
  COINS,
  "d8341c22-8cf4-428f-be3b-ada9fa8933eb", // Deutsche Nationalbibliothek
  "87766765-919e-4d3b-9071-3dd7efe984c8", // OpenEdition Journals
];

/** Where Zotero finds the title of such a record; the other title keys name the journal or the volume. */
function coinsTitleKeys(tag: URLSearchParams): string[] {
  const format = tag.get("rft_val_fmt")?.split(":").pop();
  const partOfBook = ["bookitem", "conference", "proceeding"].includes(tag.get("rft.genre") ?? "");
  if (format === "journal" || (format === "book" && partOfBook)) return ["rft.atitle"];
  if (format === "book") return ["rft.title", "rft.btitle"];
  return format ? ["rft.title"] : ["rft.title", "rft.atitle", "rft.btitle"];
}

function coinsNeeds(doc: Document): Need[] {
  const found = new Set<Need>();
  for (const span of Array.from(doc.querySelectorAll("span.Z3988[title]"))) {
    const tag = new URLSearchParams(span.getAttribute("title")!);
    const has = (...keys: string[]) => keys.some(key => tag.get(key));
    if (has(...coinsTitleKeys(tag)) && has("rft.au", "rft.aulast", "rft.creator")) continue;
    const ids = [...tag.getAll("rft_id"), ...tag.getAll("rft.identifier")].join(" ");
    if (has("rft.doi") || /info:doi|doi\.org/i.test(ids)) found.add(DOI_LOOKUP);
    if (/info:pmid/i.test(ids)) found.add(PMID_LOOKUP);
    if (has("rft.isbn") || /urn:isbn/i.test(ids)) found.add(ISBN_LOOKUP);
  }
  return [...found];
}

/** What this translator would contact besides the page it reads. */
export function translatorNeeds(translatorID: string, doc: Document): Need[] {
  if (THROUGH_COINS.includes(translatorID)) return coinsNeeds(doc);
  // Clinical Key: a book goes to the catalogues, an article to CrossRef
  if (translatorID === "a55463ba-e403-415b-80d4-284d5f9b4b15") {
    return [doc.querySelector("button[data-metadata-isbn]") ? ISBN_LOOKUP : DOI_LOOKUP];
  }
  return TRANSLATOR_NEEDS.get(translatorID) ?? [];
}
