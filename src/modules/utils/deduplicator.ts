import { getPaperZoteroItemId } from "./document-priority";
import { doiRecordsDiffer, normalizeDoi, normalizeTitle, noticeKind, sameTitle, titlesAgree, volumeName, withoutMarkup } from "./doi";
import { disagrees, isRepositoryCopy, recordType, titleMatchIsSameWork, yearAgrees, type WorkFacts } from "./match";
import { normalizeForSearch } from "./text-normalizer";
import type { PaperResult } from "../api/types";
import { isLegislativeReference, parseLegislativeReference } from "./legislative-detector";

type Card = { paper: PaperResult; legal: ReturnType<typeof isLegislativeReference>; title: string };

const cardOf = (paper: PaperResult): Card => ({
  paper,
  legal: isLegislativeReference(paper.title),
  // "Post-mortem" and "Postmortem", "Law & ethics" and "Law and ethics"
  title: normalizeTitle(withoutMarkup(paper.title).replace(/&(amp;)?/g, " and ")).replace(/ /g, ""),
});

/** `wholeTitles`: volumes and parts share what was searched for, so only equal titles are one work */
export function deduplicateResults(papers: PaperResult[], wholeTitles = false): PaperResult[] {
  const byDoi = new Map<string, PaperResult>();
  const noDoi: Card[] = [];

  for (const paper of papers) {
    const doi = normalizeDoi(paper.doi).toLowerCase();
    const existing = byDoi.get(doi);
    if (!doi) noDoi.push(cardOf(paper));
    else byDoi.set(doi, existing ? mergePapers(existing, paper) : paper);
  }

  // Two DOIs are two works; a record without one joins the card it describes
  const cards = [...byDoi.values()].map(cardOf);
  for (const card of noDoi) {
    const own = getPaperZoteroItemId(card.paper);
    const fits = cards.filter(c => isDuplicate(c, card)
      && (!wholeTitles || sameTitle(c.paper.title, card.paper.title)));
    // A statement printed in two journals: which of them this is, nobody says
    const unclear = fits.some(c => c !== fits[0] && !isDuplicate(fits[0], c));
    // Two entries of the user's own library stay separate
    const match = fits.find((c) => {
      const id = getPaperZoteroItemId(c.paper);
      return !own || !id || own === id;
    });
    if (match && !unclear) cards[cards.indexOf(match)] = cardOf(mergePapers(match.paper, card.paper));
    else cards.push(card);
  }
  return cards.map(c => c.paper);
}

/**
 * Two records are duplicates if:
 *  - both are legislative references with matching legal keys, OR
 *  - neither is one, and they share the PMID, or the title and all that both say beside it.
 *
 * If exactly one is legislative we never merge: they aren't the same kind
 * of object, even if titles happen to overlap.
 */
function isDuplicate(a: Card, b: Card): boolean {
  if (a.legal && b.legal) return legalKeysMatch(a.paper, a.legal, b.paper, b.legal);
  if (a.legal || b.legal) return false;
  const { pmid } = a.paper;
  if (pmid && b.paper.pmid) return pmid === b.paper.pmid;
  if (a.title !== b.title || !a.title) return false;
  return describesSameWork(a.paper, b.paper);
}

/** As the bridge saves them: a record that names no type becomes a book or an article */
const typeOf = (p: PaperResult) => recordType(p) || (p.isbn || p.yearOfWork ? "book" : "journalArticle");

const factsOfRecord = (p: PaperResult, preprint: boolean): WorkFacts => ({
  title: p.title, creators: p.authors, year: p.year, container: p.journal, doi: p.doi, pmid: p.pmid, isbn: p.isbn,
  itemType: typeOf(p), volume: p.volume, pages: p.pages, preprint,
});

/** Under one title: a wrong "no" shows a work twice, a wrong "yes" hides a work. */
function describesSameWork(a: PaperResult, b: PaperResult): boolean {
  // "document" is a type nobody stated: it takes the other's, for records that say who and when
  const types = [typeOf(a), typeOf(b)];
  const type = types.find(t => t !== "document") ?? "document";
  if (types.some(t => t !== type && t !== "document")) return false;
  if (types[0] !== types[1] && (!a.year || !b.year || !a.authors.length || !b.authors.length)) return false;
  const differ = (key: "issue" | "caseNumber" | "ecli" | "celex") => !!a[key] && !!b[key] && a[key] !== b[key];
  if (differ("issue") || differ("caseNumber") || differ("ecli") || differ("celex")) return false;

  const short = normalizeTitle(a.title).split(" ").length < 4;
  if (short && !a.authors.length && !b.authors.length) return false;
  if (a.yearOfWork || b.yearOfWork) {
    [a, b] = [a, b].map(p => ({ ...p, year: 0, altYears: undefined }));
  } else if (!a.year || !b.year) {
    if (short) return false;
  } else if (!yearAgrees(a.year, b) && !yearAgrees(b.year, a)) {
    // Online and in print, an article of one journal; a report of the next year is the next report
    if (type !== "journalArticle" || !a.journal || !b.journal) return false;
  }

  // Only an article has a preprint; a dataset or a thesis lodged in a repository is the work itself
  const article = type === "journalArticle";
  const x = { ...factsOfRecord(a, !article && isRepositoryCopy(b)), itemType: type };
  const y = { ...factsOfRecord(b, !article && isRepositoryCopy(a)), itemType: type };
  if (type === "book" ? volumeName(a.volume) !== volumeName(b.volume) : disagrees(x, b)) return false;
  return titleMatchIsSameWork(x, b) && titleMatchIsSameWork(y, a);
}

/**
 * Compare two detected legislative items. Match requires same jurisdiction
 * and same subType. The codeNumber must either match exactly, or one side
 * may omit the year/suffix (e.g. "Legea 46" matches "Legea 46/2003" because
 * users frequently cite without the year).
 */
function legalKeysMatch(
  a: PaperResult, matchA: ReturnType<typeof isLegislativeReference>,
  b: PaperResult, matchB: ReturnType<typeof isLegislativeReference>,
): boolean {
  if (!matchA || !matchB) return false;
  if (matchA.jurisdiction !== matchB.jurisdiction) return false;
  if (matchA.subType !== matchB.subType) return false;

  const fa = parseLegislativeReference(a.title, matchA);
  const fb = parseLegislativeReference(b.title, matchB);
  if (!fa.codeNumber || !fb.codeNumber) return false;

  if (fa.codeNumber === fb.codeNumber) return true;

  // Partial match — one cite has year/suffix, the other doesn't.
  // codeNumber forms: "46/2003" (RO), "2016/679" (EU), "2016-1691" (FR), "111-148" (US).
  const [numA] = fa.codeNumber.split(/[/-]/);
  const [numB] = fb.codeNumber.split(/[/-]/);
  const aBare = numA === fa.codeNumber;
  const bBare = numB === fb.codeNumber;
  return numA === numB && aBare !== bBare;
}

/**
 * Combine two records of the same work. `a` wins on every field it actually
 * has; `b` fills the gaps. The record of the library is always the one kept.
 *
 * Enumerating fields here is what used to break: volume, issue, pages, ISSN,
 * isbn, itemType and the legal fields were simply dropped, so a merged book
 * came out of dedup as a journalArticle with no pagination. Copying `a`
 * wholesale and back-filling from `b` keeps every field a source provided,
 * including ones added to PaperResult later.
 */
function mergePapers(a: PaperResult, b: PaperResult): PaperResult {
  if (getPaperZoteroItemId(b) && !getPaperZoteroItemId(a)) [a, b] = [b, a];
  const merged: any = { ...a };

  for (const [key, value] of Object.entries(b as any)) {
    if (value === undefined || value === null || value === "") continue;
    const current = merged[key];
    if (current === undefined || current === null || current === "") merged[key] = value;
  }

  // Fields where "present" is not the right rule.
  // A journal article has no itemType of its own, so filling would retype it: "document" only says
  // the type is not known, and a source that declares a journal article outweighs a repository copy
  const article = [a, b].find(p => !p.itemType && p.statedType === "journalArticle");
  if (article && ["document", "conferencePaper", "preprint"].includes(merged.itemType)) {
    merged.itemType = undefined;
    merged.statedType = article.statedType;
  } else if (merged.itemType === "document") {
    const known = [a, b].find(p => p.itemType !== "document");
    if (known) merged.itemType = known.itemType;
  }
  merged.id = a.id;
  merged.title = a.title.length >= b.title.length ? a.title : b.title;
  merged.authors = a.authors.length >= b.authors.length ? a.authors : b.authors;
  // The year of the work must not date an edition's ISBN and publisher.
  const dated = [a, b].filter(p => p.year);
  const year = dated.find(p => !p.yearOfWork) ?? dated[0];
  merged.year = year?.year ?? a.year;
  if (year && !year.yearOfWork) delete merged.yearOfWork;
  merged.citationCount = Math.max(a.citationCount ?? 0, b.citationCount ?? 0);
  merged.isOpenAccess = a.isOpenAccess || b.isOpenAccess;
  merged.sources = [...new Set([...a.sources, ...b.sources])];
  // One DOI or PMID is one edition, whatever year each source gives
  if ((a.doi && b.doi) || (a.pmid && b.pmid) ? doiRecordsDiffer(a, b) || otherPlace(a, b) || otherEdition({ ...a, year: 0 }, b)
    : !oneTitle(a.title, b.title) || otherEdition(a, b)) merged.conflicting = true;

  // Preserve Zotero item ID if either paper has one (already in library)
  const zoteroId = (a as any)._zoteroItemId ?? (b as any)._zoteroItemId;
  if (zoteroId) merged._zoteroItemId = zoteroId;
  // What is shown is what would be cited: the item of the library, under its own title.
  // `title` stays that of the records: other code asks it whether they are of one work.
  const own = [a, b].find(p => (p as any)._zoteroItemId);
  if (own) merged.shownTitle = own.shownTitle ?? own.title;
  return merged;
}

/** A source can put the DOI of one printing of a statement on another: year, volume and pages all say so */
function otherPlace(a: PaperResult, b: PaperResult): boolean {
  const first = (pages?: string) => pages?.match(/\d+/)?.[0];
  const differ = (x?: string, y?: string) => !!x && !!y && x !== y;
  return !!a.year && !!b.year && !yearAgrees(a.year, b) && !yearAgrees(b.year, a)
    && differ(volumeName(a.volume), volumeName(b.volume)) && differ(first(a.pages), first(b.pages));
}

/** Alike is enough to share a card, not to be ticked; laws are cited with and without their year */
const oneTitle = (a: string, b: string) => sameTitle(a, b)
  || (!!isLegislativeReference(a) && !!isLegislativeReference(b) && titlesAgree(a, b));

type Edition = Pick<PaperResult, "itemType" | "volume" | "year" | "yearOfWork">;

/** Of one book: a chapter and the whole, two volumes, or years too far apart for one edition */
export function otherEdition(a: Edition, b: Edition): boolean {
  const types = [a.itemType, b.itemType];
  if (!types.includes("book")) return false;
  if (types.includes("bookSection")) return true;
  if (a.volume && b.volume && volumeName(a.volume) !== volumeName(b.volume)) return true;
  return !a.yearOfWork && !b.yearOfWork && a.year > 0 && b.year > 0 && Math.abs(a.year - b.year) > 1;
}

/** Jaccard similarity on word bigrams — fast and good enough for title matching */
export function titleSimilarity(a: string, b: string): number {
  if (noticeKind(a) !== noticeKind(b)) return 0.0;
  // CJK has no spaces between words: count each character as one.
  const normalize = (s: string) => normalizeForSearch(s)
    .replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu, " $1 ")
    .replace(/[^\p{L}\p{N}\s]/gu, "").trim();
  const na = normalize(a);
  const nb = normalize(b);

  if (na === nb) return 1.0;
  if (!na || !nb) return 0.0;

  const bigrams = (s: string): Set<string> => {
    const set = new Set<string>();
    const words = s.split(/\s+/);
    for (let i = 0; i < words.length - 1; i++) {
      set.add(`${words[i]} ${words[i + 1]}`);
    }
    // Also add individual words for short titles
    for (const w of words) set.add(w);
    return set;
  };

  const setA = bigrams(na);
  const setB = bigrams(nb);
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}
