import { detectQueryType } from "./query-detector";

/** A page typed after the words of a search: "popescu consent p. 45" */
export interface TypedLocator {
  /** What to search for */
  query: string;
  locator: string;
  /** The part of the text that names the page */
  tail: string;
}

// A bare "p" is not enough: "mutant p 53", "vitamin p 3". Neither is a number alone: it is a year or a part of a title.
const MARK = String.raw`(?:pp?\.|pp|pag\.?|pages?|pagina|paginile|pg\.)`;
// "S12" and "e123" are pages; "V600E" and "G12C" are mutations
const PAGE = String.raw`(?:[es]\d{1,5}|\d{1,5}[a-z]?)`;
const DASH = String.raw`\-\u2010-\u2015\u2212`;
const TAIL = new RegExp(String.raw`^(.*?[^\s,;])[\s,;]+((${MARK})(\s*)(${PAGE}(?:\s*[${DASH},]\s*${PAGE})*))$`, "iu");
const YEAR = String.raw`(?:1[5-9]|20)\d\d`;
/** Volume and issue: the pages after them are those of the article */
const REFERENCE = /\d\s*\(\s*\d+[^)]*\)|\b(?:vol|no|nr|iss)\.?\s*\d|\d\s*[;:]\s*$/i;

export function splitLocator(text: string): TypedLocator | null {
  const match = text.trim().match(TAIL);
  if (!match) return null;
  const [, query, tail, mark, space, pages] = match;
  if (query.length < 2 || REFERENCE.test(query)) return null;
  // "Page" and "P." are names of authors: "prisma Page 2021", "Marinescu P. 2019", in small letters too
  if (/^P/.test(mark) && !/^pag(?:\.|ina|inile)$/i.test(mark)) return null;
  if (/^(?:p\.|page)$/.test(mark) && new RegExp(`^${YEAR}[a-z]?(?!\\d)`, "i").test(pages)) return null;
  // The year that ends a reference: "pp. 45-47, 2019"
  if (new RegExp(`,\\s*${YEAR}[a-z]?$`, "i").test(pages)) return null;
  // "p.S473" is a place in a protein, "p. S12" a page
  if (!space && /^[a-z]/i.test(pages)) return null;
  return { query, tail, locator: pages.replace(new RegExp(`\\s*[${DASH}]\\s*`, "gu"), "-").replace(/\s*,\s*/g, ", ") };
}

const isIdentifier = (text: string) => detectQueryType(text).type !== "KEYWORD" || /^(?:pmcid\s*:?\s*)?pmc\d+$/i.test(text);

/**
 * The pages of a pasted reference are those of the article. A pasted identifier, or a few plain words, with
 * one page after them are a search like a typed one.
 */
function isSearch({ query, tail }: TypedLocator): boolean {
  if (isIdentifier(query)) return true;
  return /^p(?!p)/i.test(tail) && /^\D+\d+[a-z]?$/i.test(tail)
    && /^[^\d.,;:()[\]]+$/.test(query) && query.split(/\s+/).length <= 8;
}

/** Pasted text whose page, if it ends in one, is not a page to cite */
export function pastedReference(text: string): string | null {
  const found = splitLocator(text);
  return found && isSearch(found) ? null : text;
}

/** The page to cite at the end of a pasted text */
export const pastedPage = (text: string) => (pastedReference(text) === null ? splitLocator(text) : null);

/** Does this page come from the pasted text? Also once the full stop after it is erased. */
export function comesFrom(pasted: string, tail: string): boolean {
  for (let at = pasted.indexOf(tail); at >= 0; at = pasted.indexOf(tail, at + 1)) {
    if (!/\p{L}$/u.test(pasted.slice(0, at)) && !/^[\p{L}\d]|^\s*[-\u2010-\u2015\u2212]\s*\d/u.test(pasted.slice(at + tail.length))) return true;
  }
  return false;
}
