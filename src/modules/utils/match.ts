/** Decisions about whether two records are the same work, pages, year or person. */

import type { PaperResult } from "../api/types";
import type { IdentifierKind } from "../contracts";
import { urlMatchKey } from "./url-identifiers";
import { foldLetters, normalizeDoi, sameDoi, titleConflict, titlesAgree } from "./doi";
import { isCorporateAuthor, parseAuthorName } from "./names";

function normalizePages(raw: string): string {
  return String(raw ?? "").toLowerCase().replace(/^\s*pp?\.\s*/, "")
    .replace(/[\u2010-\u2015\u2212]+|-{2,}/g, "-").replace(/\s+/g, "");
}

/** "1234-41" means 1234 to 1241; anything that does not read as a range is left as it is. */
function expandRange(range: string): string {
  const parts = range.split("-");
  if (parts.length !== 2) return range;
  const [start, end] = parts.map(p => p.trim());
  const a = start.match(/^(.*?)(\d+)$/);
  const b = end.match(/^([A-Za-z]*)(\d+)$/);
  if (!a || !b) return range;
  const [, prefix, from] = a;
  if (b[1] && b[1].toLowerCase() !== prefix.toLowerCase()) return range;
  // "S1-4" and "123.e1-5" repeat the prefix of the first page.
  const to = from.slice(0, Math.max(0, from.length - b[2].length)) + b[2];
  return Number(to) < Number(from) ? range : `${start}-${prefix}${to}`;
}

export function expandPages(raw: string): string {
  return String(raw ?? "").split(",").map(r => expandRange(r.trim())).join(", ");
}

export function samePages(a: string | undefined | null, b: string | undefined | null): boolean {
  const canonical = (s: string) => expandPages(normalizePages(s)).replace(/ /g, "");
  return !!a && !!b && canonical(a) === canonical(b);
}

/** Would writing `incoming` over `have` add nothing: the same pages, or only the first of the range? */
export function coversPages(have: string | undefined | null, incoming: string | undefined | null): boolean {
  if (samePages(have, incoming)) return true;
  const first = normalizePages(incoming ?? "");
  return !!first && !/[-,]/.test(first) && expandPages(normalizePages(have ?? "")).startsWith(first + "-");
}

/** Online and print dates of one article often fall in different years. */
export function yearAgrees(year: number, paper: { year?: number; altYears?: number[] }): boolean {
  return !!year && (paper.year === year || !!paper.altYears?.includes(year));
}

export interface Person {
  firstName?: string;
  lastName?: string;
}

function plain(s: unknown): string {
  return foldLetters(String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase())
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
}

/** Russian letters as they appear after plain() has removed the accents. */
const CYRILLIC: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", ґ: "g", д: "d", е: "e", є: "ie", ж: "zh", з: "z", и: "i", і: "i",
  к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh",
  ц: "ts", ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

const latinised = (s: string) => s.replace(/[\u0400-\u04ff]/g, c => CYRILLIC[c] ?? c);

function script(s: unknown): string {
  const t = String(s ?? "");
  return ["Latin", "Cyrillic", "Greek", "Han", "Arabic", "Hangul"]
    .find(name => new RegExp(`\\p{Script=${name}}`, "u").test(t)) ?? "";
}

const SUFFIX = /[\s,]+((jr|sr)\.?|ii|iii|iv)$/i;
const PARTICLE = /^(van|von|der|den|de|del|della|di|da|dos|du|la|le|al|el|bin|ben|ibn|st|san|mc)$/;

/** Given names as tokens; "JA" is two initials. */
function givenTokens(first: string | undefined): string[] {
  const raw = String(first ?? "").trim().replace(/(^|[\s,]+)(jr|sr)\.?$/i, "");
  const tokens = plain(raw).split(" ").filter(Boolean);
  return /^\p{Lu}{2,3}$/u.test(raw) ? [...tokens.join("")] : tokens;
}

const umlauts = (s: string | undefined) => String(s ?? "").normalize("NFC")
  .replace(/[äöü]/gi, c => ({ ä: "ae", ö: "oe", ü: "ue" })[c.toLowerCase() as "ä" | "ö" | "ü"]);
const spelledOut = (p: Person) => ({ firstName: umlauts(p.firstName), lastName: umlauts(p.lastName) });

/** Same surname (diacritics aside) and no given name or initial that says otherwise. */
export function samePerson(a: Person, b: Person): boolean {
  // "Müller" is written both "Muller" and "Mueller".
  return sameSpelling(a, b) || sameSpelling(spelledOut(a), spelledOut(b));
}

function sameSpelling(a: Person, b: Person): boolean {
  let x = plain(String(a.lastName ?? "").trim().replace(SUFFIX, ""));
  let y = plain(String(b.lastName ?? "").trim().replace(SUFFIX, ""));
  let g = givenTokens(a.firstName);
  let h = givenTokens(b.firstName);
  if (script(x) !== script(y)) {
    [x, y] = [latinised(x), latinised(y)];
    [g, h] = [g.map(latinised), h.map(latinised)];
  }
  if (!x || !y) return false;
  // A compound surname is often cut to one of its parts.
  const partOf = (whole: string, part: string) => whole.endsWith(" " + part)
    || (whole.startsWith(part + " ") && part.length > 2 && !PARTICLE.test(part));
  if (!(x === y || partOf(x, y) || partOf(y, x))) return false;
  // "Jian-Ping" and "Jianping"
  if (g.join("") === h.join("")) return true;
  return g.slice(0, h.length).every((t, i) =>
    t.length > 1 && h[i].length > 1 ? t === h[i] : t[0] === h[i][0]);
}

/**
 * Complete the user's author list from a source list without rewriting it: their
 * spelling stays, missing people go to their place. Null when one of the user's
 * authors is not in the source list, because adding could then duplicate people.
 */
export function mergeAuthorCreators<T extends Person>(
  existing: T[],
  others: Person[],
  source: T[],
): { authors: T[]; added: T[] } | null {
  const own = existing.filter(c => !/^(et al\.?|others)$/i.test((c.lastName ?? "").trim()));
  const taken = new Set<number>();
  const at: number[] = [];
  for (const c of own) {
    const i = source.findIndex((s, n) => !taken.has(n) && samePerson(c, s));
    if (i < 0) return null;
    taken.add(i);
    at.push(i);
  }
  // Someone already listed as editor or translator is not added again as author.
  const added = source.filter((s, i) => !taken.has(i) && !!s.lastName
    && (own.length > 0 || !others.some(o => samePerson(o, s))));
  if (added.length === 0) return { authors: existing, added };
  const sameOrder = at.every((n, i) => i === 0 || n > at[i - 1]);
  const authors = sameOrder
    ? source.map((s, i) => taken.has(i) ? own[at.indexOf(i)] : s).filter((s, i) => taken.has(i) || added.includes(source[i]))
    : [...own, ...added];
  return { authors, added };
}

/** Put a new author list into the creator list; other roles keep their places. */
export function spliceAuthors<T>(all: T[], isAuthorRole: (c: T) => boolean, authors: T[]): T[] {
  const queue = [...authors];
  const last = all.map(isAuthorRole).lastIndexOf(true);
  const out: T[] = [];
  all.forEach((c, i) => {
    if (!isAuthorRole(c)) out.push(c);
    else if (queue.length > 0) out.push(queue.shift()!);
    if (i === last) out.push(...queue.splice(0));
  });
  return [...queue, ...out];
}

const REPOSITORY_VENUE = /rxiv|preprint|ssrn|research square|zenodo|figshare|authorea/i;
/** bioRxiv/medRxiv, Zenodo, Research Square, SSRN, preprints.org, PsyArXiv, OSF, arXiv, figshare and others. */
const REPOSITORY_DOI = /^10\.(2196\/preprints|1590\/scielopreprints|33774|1101\/\d|64898|5281|21203|2139|20944|31234|31219|31235|48550|6084|26434|22541|36227)/i;

/** A copy lodged in a repository. Crossref sets no type, so venue and DOI prefix count too. */
export function isRepositoryCopy(r: { itemType?: string; statedType?: string; journal?: string; doi?: string }): boolean {
  return recordType(r) === "preprint" || REPOSITORY_VENUE.test(r.journal ?? "") || REPOSITORY_DOI.test(normalizeDoi(r.doi));
}

const isOwnPreprint = (own: WorkFacts) =>
  !!own.preprint || isRepositoryCopy({ journal: own.container, doi: own.doi });

/** What one side of a comparison says about itself, apart from identifiers found online. */
export interface WorkFacts {
  title: string;
  creators: Array<Person & { name?: string }>;
  year: number;
  container?: string;
  doi?: string;
  pmid?: string;
  isbn?: string;
  itemType?: string;
  edition?: string;
  volume?: string;
  preprint?: boolean;
  pages?: string;
  /** The date holds more than the year. */
  fullDate?: boolean;
}

/** Values that say where and when a work appeared: in a record of another type they mean something else. */
export const TYPE_BOUND = new Set([
  "publicationTitle", "journal", "volume", "issue", "pages", "publisher", "place", "year", "date",
  "ISSN", "issn", "journalAbbreviation",
]);
/** What the record says it is. Empty when it does not say: then it proves nothing about the type. */
export const recordType = (p: { itemType?: string; statedType?: string }) => p.itemType || p.statedType || "";
export const UNKNOWN_TYPE = "the record does not say what type of work it is";

export const typeWarning = (own: string | undefined, record: string | undefined) =>
  own && record && own !== record ? `record type is ${record}, item is ${own}` : "";

/** Titles that many unrelated works carry. */
const GENERIC_TITLE = /^((general )?(introduction|introducere)|editorial( note| comment)?|preface|prefata|foreword|cuvant inainte|obituary|in memoriam|conclusions?|concluzii|discussion|letters?( to the editor)?|reply|response|comment(ary)?|book reviews?|recenzie|news|abstracts?|index|(table of )?contents|contributors|acknowledge?ments?|summary|overview|annual report|erratum|corrigendum|correction)$/;

function named<T extends Person & { name?: string }>(list: T[] | undefined): T[] {
  return (list ?? []).filter(a => plain(a.lastName || a.name));
}

type Author = Person & { name?: string; isCorporate?: boolean };

/** Sources that send one string are read the same way as when the item is saved. */
function asPerson(a: Author): Person | null {
  if (a.lastName) return a;
  const name = String(a.name ?? "").trim().replace(SUFFIX, "");
  // A corporate name only counts whole: "Anna Court" is not "John Court".
  if (a.isCorporate || isCorporateAuthor(name)) return null;
  // "Иванов И", "Smith J.A.": initials written after the surname
  const initials = name.match(/^([^,]+?)\s+((?:\p{Lu}\.){1,3}|\p{Lu}{1,3})$/u);
  return initials && !name.includes(",")
    ? { lastName: initials[1], firstName: initials[2].replace(/\./g, "") }
    : parseAuthorName(name);
}

/** At least one person in common. A corporate name must match whole. */
export function shareAuthor(a: Author[], b: Author[]): boolean {
  return named(a).some(x => named(b).some(y => {
    if (plain(x.lastName || x.name) === plain(y.name || y.lastName)) return true;
    const p = asPerson(x);
    const q = asPerson(y);
    return !!p && !!q && samePerson(p, q);
  }));
}

/** False only when both sides name people and none is in common. */
export function authorsCompatible(a: Author[] | undefined, b: Author[] | undefined): boolean {
  const mine = named(a);
  const theirs = named(b);
  return !mine.length || !theirs.length || shareAuthor(mine, theirs);
}

/** The ISBNs of a field, each once: both lengths share nine digits; a 979 number has no short form. */
export function isbnCores(raw: string | undefined): string[] {
  const bare = String(raw ?? "").replace(/[-\u2010-\u2015\u2212]/g, "");
  return [...new Set([bare.replace(/\s/g, ""), ...bare.split(/[\s,;]+/)]
    .filter(s => /^(\d{13}|\d{9}[\dXx])$/.test(s))
    .map(s => s.length === 10 ? s.slice(0, 9) : s.startsWith("978") ? s.slice(3, 12) : s))];
}

/** What an ISBN can name; chapters carry the ISBN of their book. */
const ISBN_TYPES = ["book", "thesis", "report"];

/** Does the record carry exactly this identifier? Whether it is of the right work is another question. */
export function isExactMatch(paper: PaperResult, kind: IdentifierKind, value: string): boolean {
  const digits = (s: string | undefined) => String(s ?? "").replace(/^\D*0*/, "").trim();
  switch (kind) {
    case "DOI": return sameDoi(paper.doi, value);
    case "PMID": return !!digits(value) && digits(paper.pmid) === digits(value);
    case "PMCID": return !!digits(value) && digits(paper.pmcid) === digits(value);
    case "URL": return !!paper.url && urlMatchKey(paper.url) === urlMatchKey(value);
    case "ISBN": return ISBN_TYPES.includes(paper.itemType ?? "")
      && isbnCores(value).some(n => isbnCores(paper.isbn).includes(n));
  }
}

/** Contracted words of journal abbreviations, which are not simple prefixes. */
const CONTRACTIONS: Record<string, string> = {
  natl: "nation", intl: "internation", dtsch: "deutsch", ztschr: "zeitschr", jpn: "japan",
};

/** A journal or publisher name as words; subtitle and country add nothing. */
function venueWords(name: string): string[] {
  return plain(name.split(/ [:=] /)[0])
    .replace(/\b(united states of america|u s a)\b/g, " ")
    .split(" ").filter(w => w && !/^(of|the|and|for|de|la|si)$/.test(w));
}

/**
 * "N Engl J Med" and "JAMA" against the journal's full name. Words must be equal
 * or abbreviated: similar spelling is not enough ("Medicina", "Medicine").
 */
export function containerAgrees(a: string, b: string): boolean {
  // "(London, England)" only qualifies; two qualifiers tell namesakes apart.
  const qualified = /\s*\([^()]*\)/g;
  if (!(a.match(qualified) && b.match(qualified))) {
    [a, b] = [a.replace(qualified, ""), b.replace(qualified, "")];
  }
  const [x, y] = [venueWords(a), venueWords(b)];
  const prefixes = (short: string[], long: string[]) =>
    short.length === long.length && short.every((w, i) => long[i].startsWith(CONTRACTIONS[w] ?? w));
  const acronym = (short: string[], long: string[]) =>
    short.length === 1 && long.length > 2 && short[0] === long.map(w => w[0]).join("");
  return prefixes(x, y) || prefixes(y, x) || acronym(x, y) || acronym(y, x);
}

const editionOf = (value: unknown) => String(value ?? "").match(/\d+/)?.[0] ?? "";

/** Types that one source never files another work under by mistake. */
const DISTINCT_TYPES = ["book", "bookSection", "thesis"];

/**
 * May a title match alone stand for the same work? Conservative: a wrong "no"
 * adds a second library item, a wrong "yes" cites somebody else's work.
 * Without authors on one side the title must be at least four words, not a
 * generic heading, and the year must agree; a generic heading needs authors on
 * both sides.
 */
export function titleMatchIsSameWork(
  own: WorkFacts,
  other: {
    title?: string; authors?: Array<Person & { name?: string }>; year?: number; altYears?: number[];
    journal?: string; journalAbbreviation?: string; doi?: string; pmid?: string; isbn?: string; itemType?: string;
    volume?: string; pages?: string; edition?: string;
  },
): boolean {
  if (own.doi && other.doi && !sameDoi(own.doi, other.doi)) return false;
  if (own.pmid && other.pmid && own.pmid !== other.pmid) return false;
  const x = isbnCores(own.isbn);
  const y = isbnCores(other.isbn);
  if (x.length && y.length && !x.some(i => y.includes(i))) return false;
  // A type, volume, pages or journal that is no repository shows a published version.
  if (isRepositoryCopy(other) ? !isOwnPreprint(own)
    : own.preprint && !!(other.itemType || other.volume || other.pages || other.journal)) return false;
  if (titleConflict(own.title, other.title)) return false;
  if (own.itemType && other.itemType && own.itemType !== other.itemType
    && (DISTINCT_TYPES.includes(own.itemType) || DISTINCT_TYPES.includes(other.itemType))) return false;
  const mineEdition = editionOf(own.edition);
  const theirEdition = editionOf(other.edition);
  if (mineEdition && theirEdition && mineEdition !== theirEdition) return false;
  const bothYears = own.year > 0 && (other.year ?? 0) > 0;
  const sameYear = yearAgrees(own.year, other);
  // A book of another year is as a rule another edition, unless the publisher is the same
  // and no edition is stated on one side only.
  if (own.itemType === "book" && bothYears && !sameYear
    && !(mineEdition === theirEdition && own.container && other.journal && containerAgrees(own.container, other.journal))) return false;
  if (bothYears && !sameYear && Math.abs(own.year - other.year!) > 1) return false;

  const generic = GENERIC_TITLE.test(plain(own.title));
  const containerOk = !own.container || !other.journal || containerAgrees(own.container, other.journal)
    || (!!other.journalAbbreviation && containerAgrees(own.container, other.journalAbbreviation));
  const mine = named(own.creators);
  const theirs = named(other.authors);
  if (mine.length && theirs.length) {
    if (!shareAuthor(mine, theirs)) return false;
    if (generic) return containerOk && sameYear;
    // Without two DOIs to compare, the journal tells two articles apart; publishers are spelled too freely.
    return containerOk || !!(own.doi && other.doi) || own.itemType === "book";
  }
  if (generic || !containerOk) return false;
  if (!mine.length && !theirs.length) return true;
  const words = plain(own.title)
    .replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, " $& ")
    .split(" ").filter(Boolean).length;
  // An undated statute or case is still identified by its number and title.
  const legal = ["statute", "bill", "case", "hearing"].includes(own.itemType ?? "");
  return words >= 4 && (sameYear || (legal && !bothYears));
}

export function factsOf(item: any): WorkFacts {
  const field = (name: string) => {
    try { return String(item.getField(name) ?? "").trim(); } catch { return ""; /* not on this type */ }
  };
  const date = field("date");
  const year = date.match(/\b\d{4}\b/)?.[0] || "";
  return {
    title: field("title"),
    creators: item.getCreators?.() ?? [],
    year: Number(year),
    fullDate: !!year && date !== year,
    container: field("publicationTitle") || field("publisher"),
    doi: field("DOI"),
    pmid: field("extra").match(/PMID:\s*(\d+)/)?.[1],
    isbn: field("ISBN"),
    itemType: item.itemType,
    edition: field("edition"),
    volume: field("volume"),
    preprint: item.itemType === "preprint",
    pages: field("pages"),
  };
}

/** Outcome of looking an item's identifier up. */
export type Lookup = "ok" | "no-answer" | "not-found" | "contradiction";

/** Any other failure (timeout, 429, 5xx, network) says nothing about the identifier. */
export function isNotFoundError(err: unknown): boolean {
  return /HTTP 404\b|status code 404\b/.test(String((err as any)?.message ?? err));
}

type Record_ = {
  title?: string; authors?: Array<Person & { name?: string }>; year?: number; altYears?: number[]; doi?: string;
  journal?: string; journalAbbreviation?: string; volume?: string; pages?: string; itemType?: string;
};

/** Where the article appeared, compared only as far as both sides say. */
function placeDiffers(own: WorkFacts, record: Record_) {
  const both = (a?: string, b?: string) => !!a && !!b;
  return {
    journal: both(own.container, record.journal) && !containerAgrees(own.container!, record.journal!)
      && !(record.journalAbbreviation && containerAgrees(own.container!, record.journalAbbreviation)),
    volume: both(own.volume, record.volume) && String(own.volume).trim() !== String(record.volume).trim(),
    pages: both(own.pages, record.pages)
      && !coversPages(own.pages, record.pages) && !coversPages(record.pages, own.pages),
  };
}

export function disagrees(own: WorkFacts, record: Record_): boolean {
  return Object.values(placeDiffers(own, record)).some(Boolean);
}

/**
 * Evidence beside the title that a record is another work. A title that differs
 * alone (translation, subtitle, typo) proves nothing about the identifier.
 */
export function contradicts(own: WorkFacts, record: Record_): boolean {
  const mine = named(own.creators);
  const theirs = named(record.authors);
  // Names in different scripts that do not transliterate alike are unknown, not different.
  const comparable = mine.some(a => theirs.some(b => script(a.lastName || a.name) === script(b.lastName || b.name)));
  if (comparable && !shareAuthor(mine, theirs)) return true;
  if (own.year && record.year && !yearAgrees(own.year, record) && Math.abs(own.year - record.year) > 1) return true;
  // Page numbers are written in too many ways to speak alone.
  const place = placeDiffers(own, record);
  return place.pages && place.journal;
}

/**
 * Safe to apply without asking? A record found by the item's identifier is,
 * unless authors or a full date disagree. A title match needs title, authors
 * and year to agree, and must not be a repository copy or sit elsewhere in the
 * literature. Another DOI than the item's is certain only when the item's was
 * disproved and the same journal stands on both sides.
 */
export function certainMatch(own: WorkFacts, record: Record_, byIdentifier: boolean, doiDisproved = false): boolean {
  if (titleConflict(own.title, record.title)) return false;
  const mine = named(own.creators);
  const theirs = named(record.authors);
  const shared = shareAuthor(mine, theirs);
  const place = placeDiffers(own, record);
  const byTitle = titlesAgree(own.title, record.title) && shared && yearAgrees(own.year, record)
    && (isOwnPreprint(own) || !isRepositoryCopy(record))
    && !place.journal;
  if (own.doi && record.doi && !sameDoi(own.doi, record.doi)) {
    return doiDisproved && !byIdentifier && byTitle && !!own.container && !!record.journal && !place.journal;
  }
  // The item's DOI is not confirmed by this record: everything else has to fit.
  if (own.doi && !record.doi && disagrees(own, record)) return false;
  if (byIdentifier || sameDoi(own.doi, record.doi)) {
    if (mine.length && theirs.length && !shared) return false;
    return !(own.fullDate && record.year && !yearAgrees(own.year, record));
  }
  return byTitle;
}
