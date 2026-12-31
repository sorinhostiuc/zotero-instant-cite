/**
 * DOI handling: normalization, structural validation and DOI ↔ record
 * concordance.
 *
 * A DOI is only usable as an identifier if the record it resolves to really is
 * the article the Zotero item describes. Every lookup that starts from a DOI
 * must run its result through `titlesAgree` before any field is written —
 * otherwise one wrong DOI silently rewrites journal, year, volume, pages and
 * authors with a completely different article's metadata.
 */

import { titleSimilarity } from "./deduplicator";
import { shareAuthor } from "./match";

/** Strip URL prefixes, the "doi:" scheme and surrounding whitespace. */
export function normalizeDoi(raw: string | undefined | null): string {
  if (!raw) return "";
  return String(raw)
    .trim()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "")
    .trim();
}

/**
 * A structurally complete DOI: `10.<registrant>/<suffix>`.
 *
 * Reference lists routinely produce truncated DOIs such as
 * "10.1016/j.pec.2021." — the article id is missing. CrossRef 404s on those,
 * but a free-text search matches hundreds of real papers, so a fragment must
 * never be treated as an identifier.
 */
export function isWellFormedDoi(raw: string | undefined | null): boolean {
  const doi = normalizeDoi(raw);
  if (!/^10\.\d{4,9}\/\S+$/.test(doi)) return false;
  const suffix = doi.slice(doi.indexOf("/") + 1);
  if (suffix.length < 3) return false;
  // Trailing separator = the suffix was cut off mid-way.
  return !/[.\-/;:,_]$/.test(suffix);
}

/** Case-insensitive DOI equality after normalization. */
export function sameDoi(a: string | undefined | null, b: string | undefined | null): boolean {
  const na = normalizeDoi(a).toLowerCase();
  const nb = normalizeDoi(b).toLowerCase();
  return !!na && na === nb;
}

/** Below this bigram-Jaccard score two titles are treated as different works. */
export const TITLE_AGREEMENT_MIN = 0.55;

/** Letters that Unicode does not split into base and accent. */
const UNSPLIT: Record<string, string> = { ø: "o", ł: "l", ß: "ss", æ: "ae", œ: "oe", đ: "d", ħ: "h", ı: "i" };

export function foldLetters(s: string): string {
  return s.replace(/[øłßæœđħı]/g, c => UNSPLIT[c]);
}

export function normalizeTitle(s: string): string {
  // Only the Latin/Greek/Cyrillic accent block is dropped: other scripts need their marks.
  // "10,000" is one number and "2010-19" the same span as "2010-2019".
  const numbers = s.replace(/(\d)[,.](?=\d{3}\b)/g, "$1")
    .replace(/\b(19|20)(\d\d)[-\u2010-\u2015](\d\d)(?![\d-])/g, "$1$2-$1$3");
  return foldLetters(numbers.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase())
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
}

/** Notices and answers quote the title of the work they are about, but are other works. */
const NOTICE_KINDS: Array<[string, RegExp]> = [
  ["erratum", /^((publisher'?s?|author) )?(erratum|errata|erata|corrigendum|corrigenda)\b|^addendum( to)? ?:|^(correction|addendum) (to|of|for) (["\u201c]|.{0,80}\bet al\b)|^((publisher'?s?|author) )?correction( (to|for))? ?:|^(publisher'?s?|author) correction\b|[([](erratum|corrigendum|correction)[)\]]\W*$/],
  ["retraction", /^retraction( (notice|note|statement))?( (to|of|for))? ?:|^retraction (notice|note)\b|^notice of retraction\b|^retraction of ["\u201c']/],
  ["concern", /^expression of concern\b/],
  ["comment", /^(comments?|commentary) (on|to)\b|^(comments?|commentary|re) ?:/],
  ["reply", /^((the )?authors?['\u2019]?s?['\u2019]? )?(in )?(reply|response) ?:|^((the )?authors?['\u2019]?s?['\u2019]? )?(in )?reply to\b|^(in )?response to (["\u201c\u2018']|(the )?(comments?|letter)\b)/],
];

export function noticeKind(title: string | undefined | null): string {
  const t = String(title ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/\s+/g, " ").trim();
  return NOTICE_KINDS.find(([, re]) => re.test(t))?.[0] ?? "";
}

function editionNumber(title: string): string {
  return title.match(/\b(\d+) ?(st|nd|rd|th) (edition|ed)\b/i)?.[1] ?? "";
}

/** "Correction to <title>" without quotes or colon only shows next to the title itself. */
function isNoticeAbout(notice: string, work: string): boolean {
  const lead = /^((publisher s|author) )?(correction|addendum|amendment|erratum|corrigendum)( (to|for|of))? /;
  const prefix = notice.match(lead)?.[0];
  return !!prefix && !lead.test(work) && work.length >= 15 && notice.slice(prefix.length).endsWith(work);
}

const ROMAN = ["", "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x"];

function partNumber(title: string): string {
  const n = title.match(/\b(?:part|partea|vol|volume|volumul|chapter|capitolul) ([ivx]+|\d+)\b/)?.[1] ?? "";
  return n && ROMAN.indexOf(n) > 0 ? String(ROMAN.indexOf(n)) : n;
}

/** "Vol. 2", "II" and "2" are one volume; other names stay as they are */
export function volumeName(volume: unknown): string {
  const text = normalizeTitle(String(volume ?? "")).replace(/^(vol|volume|volumul|part|partea|band|tome?) /, "");
  return ROMAN.indexOf(text) > 0 ? String(ROMAN.indexOf(text)) : text;
}

export const withoutMarkup = (title: string) => title.replace(/<\/?[a-z][^<>]*>/gi, "");

/** Letter for letter the same title, but for case, accents, punctuation and markup */
export function sameTitle(a: string | undefined, b: string | undefined): boolean {
  const title = normalizeTitle(withoutMarkup(a ?? ""));
  return !!title && title === normalizeTitle(withoutMarkup(b ?? ""));
}

/**
 * One book under one ISBN? Two volumes can carry the number of their set and share most of their title:
 * only a missing subtitle that names no volume is no difference.
 */
export function sameBook(a: string, b: string): boolean {
  const [short, long] = [a, b].map(t => ` ${normalizeTitle(withoutMarkup(t).replace(/&(amp;)?/g, " and "))} `).sort((x, y) => x.length - y.length);
  if (!short.trim() || titleConflict(a, b)) return false;
  // "Post-mortem" and "Postmortem"
  if (short.replace(/ /g, "") === long.replace(/ /g, "")) return true;
  return long.includes(short)
    && !/ (?:\d+|[ivx]+|vol\w*|part\w*|band|tom\w*|book|set|supplement\w*) /.test(long.replace(short, "  ").replace(/ /g, "  "));
}

/**
 * Is the record behind an identifier surely this work? One or two words are found in many titles:
 * "Sepsis" may be a short form of "Sepsis in marathon runners", or another article of the same author.
 */
export function surelySameTitle(a: string, b: string): boolean {
  const [x, y] = [a, b].map(t => normalizeTitle(withoutMarkup(t).replace(/&(amp;)?/g, " and ")));
  if (!x || !y) return true;
  if (titleConflict(a, b)) return false;
  if (x.replace(/ /g, "") === y.replace(/ /g, "")) return true;
  return Math.min(x.split(" ").length, y.split(" ").length) >= 3 && titlesAgree(x, y);
}

/** Records with one DOI: may they still be of different works? A translated title alone does not say so. */
export function doiRecordsDiffer(a: TitledRecord, b: TitledRecord): boolean {
  const x = withoutMarkup(a.title), y = withoutMarkup(b.title);
  if (titlesAgree(x, y)) return false;
  if (titleConflict(x, y)) return true;
  const years = !a.year || !b.year || Math.abs(a.year - b.year) <= 1;
  return !(years && shareAuthor(a.authors ?? [], b.authors ?? []));
}
type TitledRecord = { title: string; year?: number; authors?: Array<{ name?: string; lastName?: string }> };

/** Each side has a number that the other lacks: "report 2019" and "report 2020". */
function numbersConflict(a: string, b: string): boolean {
  const x: string[] = a.match(/\d+/g) ?? [];
  const y: string[] = b.match(/\d+/g) ?? [];
  return x.some(n => !y.includes(n)) && y.some(n => !x.includes(n));
}

const NEGATION = /\b(not|no|never|cannot|without|nu|fara)\b|\b\p{L}+n t\b/gu;

/** The same words, negated on one side only. */
function negationConflict(a: string, b: string): boolean {
  if ((a.match(NEGATION)?.length ?? 0) === (b.match(NEGATION)?.length ?? 0)) return false;
  const bare = (s: string) => s.replace(NEGATION, " ").replace(/\s+/g, " ").trim();
  return titleSimilarity(bare(a), bare(b)) >= 0.8;
}

/**
 * Signs that two titles belong to different works however many words they share.
 * Unlike a low similarity, a translation does not produce them.
 */
export function titleConflict(first: string | undefined | null, second: string | undefined | null): boolean {
  const a = normalizeTitle(String(first ?? ""));
  const b = normalizeTitle(String(second ?? ""));
  if (!a || !b) return false;
  if (noticeKind(first) !== noticeKind(second)) return true;
  const different = (x: string, y: string) => !!x && !!y && x !== y;
  return different(editionNumber(a), editionNumber(b)) || different(partNumber(a), partNumber(b))
    || numbersConflict(a, b) || negationConflict(a, b) || isNoticeAbout(a, b) || isNoticeAbout(b, a);
}

/**
 * Do these two titles describe the same work?
 *
 * Deliberately permissive — sources differ in subtitle handling, truncation
 * and punctuation — but strict enough to catch "this DOI belongs to another
 * paper". An empty title on either side means there is nothing to contradict,
 * so the check passes.
 */
export function titlesAgree(
  itemTitle: string | undefined | null,
  recordTitle: string | undefined | null,
  min: number = TITLE_AGREEMENT_MIN,
): boolean {
  const a = normalizeTitle(String(itemTitle ?? ""));
  const b = normalizeTitle(String(recordTitle ?? ""));
  if (!a || !b) return true;
  if (titleConflict(itemTitle, recordTitle)) return false;
  if (a === b) return true;
  // One side truncated or missing the subtitle.
  if (a.includes(b) || b.includes(a)) return true;
  if (titleSimilarity(a, b) >= min) return true;

  // Vocabulary containment — catches reordered subtitles and added series info.
  const wa = new Set(a.split(" "));
  const wb = new Set(b.split(" "));
  const [small, big] = wa.size <= wb.size ? [wa, wb] : [wb, wa];
  if (small.size < 4) return false;
  let hits = 0;
  for (const w of small) if (big.has(w)) hits++;
  return hits / small.size >= 0.8;
}

/** Query string that pins Europe PMC to an exact DOI instead of free text. */
export function europePmcDoiQuery(doi: string): string {
  return `DOI:"${normalizeDoi(doi)}"`;
}

function normalizeName(s: unknown): string {
  return foldLetters(String(s ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase())
    .replace(/[^\p{L}]+/gu, " ").trim();
}

/**
 * Could these be the people of the same work? True when a surname from the item
 * appears among the record's authors, or when either side names nobody.
 */
export function authorsAgree(
  creators: Array<{ lastName?: string }> | undefined | null,
  authors: Array<{ name?: string; lastName?: string }> | undefined | null,
): boolean {
  const surnames = (creators ?? []).map(c => normalizeName(c.lastName)).filter(Boolean);
  const names = (authors ?? []).map(a => " " + normalizeName((a.name ?? "") + " " + (a.lastName ?? "")) + " ")
    .filter(n => n.trim());
  if (surnames.length === 0 || names.length === 0) return true;
  return surnames.some(s => names.some(n => n.includes(" " + s + " ")));
}

export function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

const CLOSERS: Record<string, string> = { ")": "(", "]": "[", "}": "{", ">": "<" };

/**
 * Cut the punctuation that follows a DOI in running text. A closing bracket
 * stays when the DOI opened it: brackets are legal DOI characters.
 */
export function trimDoiTail(raw: string): string {
  let doi = raw.trim();
  for (;;) {
    const last = doi.slice(-1);
    const open = CLOSERS[last];
    const unbalanced = open !== undefined && doi.split(last).length > doi.split(open).length;
    if (!unbalanced && !/[.,;:'"\u00bb\u201d\u2019]/.test(last)) return doi;
    doi = doi.slice(0, -1).trimEnd();
  }
}
