import { getPaperZoteroItemId } from "./document-priority";
import { authorsAgree, doiRecordsDiffer, noticeKind, sameTitle, titlesAgree, volumeName } from "./doi";
import { normalizeForSearch } from "./text-normalizer";
import type { PaperResult } from "../api/types";
import { isLegislativeReference, parseLegislativeReference } from "./legislative-detector";

/** `wholeTitles`: volumes and parts share what was searched for, so only equal titles are one work */
export function deduplicateResults(papers: PaperResult[], wholeTitles = false): PaperResult[] {
  const byDoi = new Map<string, PaperResult>();
  const noDoi: PaperResult[] = [];

  for (const paper of papers) {
    if (paper.doi) {
      const key = paper.doi.toLowerCase();
      const existing = byDoi.get(key);
      if (existing) {
        byDoi.set(key, mergePapers(existing, paper));
      } else {
        byDoi.set(key, paper);
      }
    } else {
      noDoi.push(paper);
    }
  }

  // Deduplicate no-DOI papers: legislative-key match takes priority,
  // otherwise fall back to title similarity.
  const uniqueNoDoi: PaperResult[] = [];
  for (const paper of noDoi) {
    const match = uniqueNoDoi.findIndex(existing =>
      isDuplicate(existing, paper) && (!wholeTitles || sameTitle(existing.title, paper.title)));
    if (match >= 0) {
      uniqueNoDoi[match] = mergePapers(uniqueNoDoi[match], paper);
    } else {
      uniqueNoDoi.push(paper);
    }
  }

  return [...byDoi.values(), ...uniqueNoDoi];
}

/**
 * Two items are duplicates if:
 *  - both are legislative references with matching legal keys, OR
 *  - neither is a legislative reference and titles are >80% similar.
 *
 * If exactly one is legislative we never merge — they aren't the same kind
 * of object, even if titles happen to overlap.
 */
function isDuplicate(a: PaperResult, b: PaperResult): boolean {
  const legalA = isLegislativeReference(a.title);
  const legalB = isLegislativeReference(b.title);

  if (legalA && legalB) {
    return legalKeysMatch(a, legalA, b, legalB);
  }
  if (legalA || legalB) {
    return false;
  }
  // Two entries of the user's own library stay separate, and a shared title
  // ("Forensic medicine") by other people is another work.
  const idA = getPaperZoteroItemId(a);
  const idB = getPaperZoteroItemId(b);
  if (idA && idB && idA !== idB) return false;
  if (!authorsAgree(a.authors, b.authors) && !authorsAgree(b.authors, a.authors)) return false;
  return titleSimilarity(a.title, b.title) > 0.80;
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
 * has; `b` fills the gaps.
 *
 * Enumerating fields here is what used to break: volume, issue, pages, ISSN,
 * isbn, itemType and the legal fields were simply dropped, so a merged book
 * came out of dedup as a journalArticle with no pagination. Copying `a`
 * wholesale and back-filling from `b` keeps every field a source provided,
 * including ones added to PaperResult later.
 */
function mergePapers(a: PaperResult, b: PaperResult): PaperResult {
  const merged: any = { ...a };

  for (const [key, value] of Object.entries(b as any)) {
    if (value === undefined || value === null || value === "") continue;
    const current = merged[key];
    if (current === undefined || current === null || current === "") merged[key] = value;
  }

  // Fields where "present" is not the right rule.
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
  // One DOI is one edition, whatever year each source gives
  if (a.doi && b.doi ? doiRecordsDiffer(a, b) || otherEdition({ ...a, year: 0 }, b)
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
