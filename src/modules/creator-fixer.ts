/**
 * Creator Fixer: scan the library for misidentified or missing creators.
 *
 * Finds:
 * 1. Corporate/institutional names parsed as personal names (e.g. court names)
 * 2. First name / last name inversions
 * 3. Case items with court name as personal author
 * 4. With CrossRef: names in one string, missing authors
 *
 * The scans only propose; the shared preview decides what is written.
 */

import { isCorporateAuthor, parseAuthorName } from "./zotero-bridge";
import { isByline } from "./utils/names";
import { consentOrSay, SourceAccess } from "./source-consent";
import { lookupCrossRefDOI } from "./api/crossref";
import { searchEuropePMC } from "./api/europepmc";
import { searchOpenLibrary } from "./api/open-library";
import { searchGoogleBooks } from "./api/google-books";
import { sameDoi, titlesAgree } from "./utils/doi";
import { certainMatch, factsOf, isNotFoundError, mergeAuthorCreators, samePerson, spliceAuthors } from "./utils/match";
import {
  creatorsOf, planFor, type CreatorEdit, type ItemPlan, type JournalCreator, type PlannedChange,
} from "./change-journal";
import { ensureActive, type Operation } from "./lifecycle";
import { isbnCores } from "./update-plan";
import { openReview, type ReviewContent } from "./review-dialog";
import type { PaperResult } from "./api/types";

type Progress = (done: number, total: number) => void;

const words = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .split(/[^\p{L}\p{N}]+/u).filter(Boolean).sort().join(" ");
const fullName = (c: { firstName?: string; lastName?: string }) => [c.firstName, c.lastName].filter(Boolean).join(" ").trim();

/** Words that name an institution, as whole words: "Betancourt" and "L'Hospital" are people. */
function isSurelyCorporate(name: string): boolean {
  if (name.split(/\s+/).length < 3) return false;
  return /\b(organi[sz]ation|consortium|committee|university|institute|ministry|commission|collaboration|association|society|council|foundation|department|agency|academy)\b/i.test(name)
    || /\bcourt\b.* of /i.test(name + " ");
}

function sourceCreators(paper: PaperResult): JournalCreator[] {
  return (paper.authors ?? []).filter(a => isByline(a) && (a.lastName || a.name || "").trim()).map(a => {
    const corporate = a.isCorporate || (!a.lastName && !a.firstName && isCorporateAuthor(a.name));
    // Some sources give one string only: it is not a surname.
    const parts = !corporate && !a.lastName ? parseAuthorName(a.name) : a;
    return {
      firstName: corporate ? "" : parts.firstName || "",
      lastName: (corporate ? a.name || a.lastName : parts.lastName || a.name) || "",
      fieldMode: corporate ? 1 : 0,
      creatorType: "author",
    };
  });
}

/**
 * What looks wrong in the creator list, without changing the item. `record` is
 * the CrossRef record of the item's own DOI, when it was asked for.
 */
export function planCreatorFixes(item: any, record?: PaperResult | null): PlannedChange[] {
  const creators = creatorsOf(item);
  const court = item.itemType === "case" ? safeGetField(item, "court") : "";
  const known = record ? sourceCreators(record) : [];
  const source = record ? "CrossRef" : "name check";
  const changes: PlannedChange[] = [];
  // The list as it would be, for finding out who is missing.
  const effective = [...creators];
  const propose = (index: number, creator: JournalCreator, certain: boolean, from: string, reason?: string) => {
    effective[index] = creator;
    changes.push({ field: "creators", old: creators, new: [], source: from, certain, reason, creatorEdits: [{ index, creator }] });
  };

  creators.forEach((c, i) => {
    const name = fullName(c);
    if (c.fieldMode === 1 || !name) return;
    const corporate = (lastName: string) => ({ ...c, firstName: "", lastName, fieldMode: 1 });

    if (court && isCourtMatch(name, court)) {
      const exact = words(name) === words(court);
      propose(i, corporate(court), exact, "court of the case", exact ? undefined : "only a part of the court's name");
      return;
    }
    if (known.some(k => k.fieldMode === 1 && words(k.lastName) === words(name))) {
      propose(i, corporate(name), true, source);
      return;
    }
    // The record lists this person as written here: nothing to correct.
    if (known.some(k => k.fieldMode !== 1 && samePerson(c, k) && words(k.lastName) === words(c.lastName))) return;

    if (isCorporateAuthor(name)) {
      const sure = isSurelyCorporate(name);
      propose(i, corporate(name), sure, "name check", sure ? undefined : "may be a person's name");
      return;
    }
    const swapped = { ...c, firstName: c.lastName, lastName: c.firstName };
    if (c.firstName && c.lastName) {
      const confirmed = known.some(k => samePerson(swapped, k) && words(k.lastName) === words(swapped.lastName));
      if (confirmed || detectInversion(c.firstName, c.lastName)) {
        propose(i, swapped, confirmed, confirmed ? source : "name check",
          confirmed ? undefined : "short surnames such as Li look like initials");
        return;
      }
    }
    // The same words split in another way.
    const other = known.find(k => k.fieldMode !== 1 && k.lastName !== c.lastName && words(fullName(k)) === words(name));
    if (other) {
      propose(i, { ...c, firstName: other.firstName, lastName: other.lastName }, !c.firstName, source,
        c.firstName ? "the record splits this name differently" : undefined);
    }
  });

  if (record) {
    const missing = planMissingAuthors(item, creators, effective, record, sameWork(item, record));
    if (missing) changes.push(missing);
  }
  return changes;
}

const isAuthorCreator = (c: JournalCreator) => c.creatorType === "author";
const isPlaceholder = (c: JournalCreator) => !fullName(c) || /^(et al\.?|others)$/i.test(c.lastName);

/** The record of the item's own identifier, with nothing in it that points to another work. */
function sameWork(item: any, record: PaperResult): boolean {
  return certainMatch({ ...factsOf(item), creators: creatorsOf(item).filter(c => !isPlaceholder(c)) }, record, true);
}

/**
 * People the record has and the item lacks, each at their place. The user's own
 * entries stay as they are. When one of them is not in the record nobody can
 * say who is missing, so the additions are uncertain.
 */
function planMissingAuthors(
  item: any, base: JournalCreator[], effective: JournalCreator[], record: PaperResult, sureRecord: boolean,
): PlannedChange | null {
  const source = sourceCreators(record);
  const others = effective.filter(c => !isAuthorCreator(c));
  const own = effective.filter(c => isAuthorCreator(c) && !isPlaceholder(c));
  if (source.length <= own.length) return null;

  const merged = mergeAuthorCreators(own, others, source);
  const added = merged ? merged.added : source.filter(s => !effective.some(c => samePerson(c, s) || words(fullName(c)) === words(fullName(s))));
  if (added.length === 0) return null;

  const end = base.map(isAuthorCreator).lastIndexOf(true) + 1;
  const order = merged ? merged.authors : [...own, ...added];
  const edits: CreatorEdit[] = added.map(creator => {
    const next = order.slice(order.indexOf(creator) + 1).find(c => !added.includes(c));
    return { index: next ? effective.indexOf(next) : end, creator, insert: true };
  });
  base.forEach((c, index) => {
    if (isAuthorCreator(c) && isPlaceholder(c)) edits.push({ index, creator: null });
  });
  return {
    field: "creators", old: base, new: [], creatorEdits: edits,
    source: record.sources?.[0] || "CrossRef",
    certain: !!merged && sureRecord,
    reason: !merged ? "one of the item's authors is not in the record"
      : sureRecord ? undefined : "the record may be another work",
  };
}

async function regularItemIds(): Promise<number[]> {
  const s = new Zotero.Search();
  (s as WritableSearch).libraryID = Zotero.Libraries.userLibraryID;
  s.addCondition("noChildren", "true" as any);
  return s.search();
}

async function eachItem(op: Operation, onProgress: Progress | undefined, visit: (item: any) => Promise<void>) {
  const ids = await regularItemIds();
  Zotero.log(`[InstantCite] Creators: scanning ${ids.length} items`);
  for (let i = 0; i < ids.length; i++) {
    ensureActive(op);
    const item = Zotero.Items.get(ids[i]);
    if (item && !item.isNote() && !item.isAttachment()) await visit(item);
    if (i % 20 === 0) {
      onProgress?.(i, ids.length);
      await new Promise(r => setTimeout(r, 0));
    }
  }
  ensureActive(op);
}

const unanswered = (n: number) => n > 0 ? `${n} item(s) could not be checked online: no answer from the database.` : undefined;

/** Fix Creators: the proposals for the whole library. Saves nothing. */
export async function scanCreators(crossrefVerify: boolean, op: Operation, onProgress?: Progress,
  access = new SourceAccess(),
): Promise<ReviewContent> {
  const doiLookup = access.gate("CrossRef", lookupCrossRefDOI);
  const plans: ItemPlan[] = [];
  let failed = 0;
  await eachItem(op, onProgress, async item => {
    const doi = crossrefVerify ? safeGetField(item, "DOI").trim() : "";
    let record: PaperResult | null = null;
    if (doi) {
      try {
        record = (await doiLookup(doi)).results[0] ?? null;
      } catch (e) {
        if (!isNotFoundError(e)) failed++;
      }
    }
    // A mistyped DOI leads to somebody else's authors.
    if (record && !titlesAgree(safeGetField(item, "title"), record.title)) record = null;
    const changes = planCreatorFixes(item, record);
    if (changes.length > 0) plans.push(planFor(item, changes));
  });
  return { plans, intro: unanswered(failed) };
}

/** The strict part of the name check, for the single-item AutoUpdate. */
export function certainCreatorFixes(item: any): PlannedChange[] {
  return planCreatorFixes(item).filter(c => c.certain);
}

/**
 * Check if a creator name matches the court field (possibly split across first/last).
 * E.g. firstName="Court of Appeals of", lastName="Minnesota" for court="Court of Appeals of Minnesota"
 */
function isCourtMatch(fullName: string, court: string): boolean {
  const normFull = fullName.toLowerCase().replace(/\s+/g, " ").trim();
  const normCourt = court.toLowerCase().replace(/\s+/g, " ").trim();
  // Exact match or one contains the other
  if (normFull === normCourt) return true;
  if (normCourt.includes(normFull) && normFull.length > 5) return true;
  if (normFull.includes(normCourt) && normCourt.length > 5) return true;
  return false;
}

/**
 * Heuristic: detect if firstName and lastName are likely swapped.
 *
 * Signals that indicate inversion:
 * - lastName is one to three capitals while firstName is an ordinary word
 *
 * Several given names are no signal: "J. R. R. Tolkien", "Ana Maria Elena Popescu".
 */
function detectInversion(firstName: string, lastName: string): boolean {
  // "Smith" + "JA" is swapped; "WEI" + "LI" is a name typed in capitals.
  return /^[A-Z]{1,3}$/.test(lastName.trim()) && /[a-z]{2}/.test(firstName);
}

function safeGetField(item: any, field: string): string {
  try { return (item.getField(field) as string) || ""; } catch { return ""; }
}

export function isAuthor(c: any): boolean {
  if (c.creatorTypeID !== undefined) return Zotero.CreatorTypes.getName(c.creatorTypeID) === "author";
  return !c.creatorType || c.creatorType === "author";
}

/** The first database that knows the item, and whether it was found by the item's own identifier. */
async function findAuthorRecord(item: any, access: SourceAccess): Promise<{ paper: PaperResult | null; exact: boolean; failed: boolean }> {
  const doi = safeGetField(item, "DOI").trim();
  const isbn = safeGetField(item, "ISBN").trim();
  const doiLookup = access.gate("CrossRef", lookupCrossRefDOI);
  const openLibrary = access.gate("OpenLibrary", searchOpenLibrary);
  const googleBooks = access.gate("GoogleBooks", searchGoogleBooks);
  const europePmc = access.gate("EuropePMC", searchEuropePMC);
  let failed = false;
  const ask = async (run: () => Promise<{ results: PaperResult[] }>, isOwn: (p: PaperResult) => boolean) => {
    try {
      const { results } = await run();
      const own = results.find(isOwn);
      return own || results[0] ? { paper: own ?? results[0], exact: !!own, failed: false } : null;
    } catch (e) {
      if (!isNotFoundError(e)) failed = true;
      return null;
    }
  };
  const ownIsbn = (p: PaperResult) => isbnCores(p.isbn ?? "").some(x => isbnCores(isbn).includes(x));
  const found = (doi && await ask(() => doiLookup(doi), () => true))
    || (isbn && item.itemType === "book" && (
      await ask(() => openLibrary({ query: isbn, maxResults: 3 }), ownIsbn)
      || await ask(() => googleBooks({ query: isbn, maxResults: 3 }), ownIsbn)))
    || (doi && await ask(() => europePmc({ query: doi, maxResults: 3 }), p => sameDoi(p.doi, doi)));
  return found || { paper: null, exact: false, failed };
}

/** Restore Authors: items that have fewer authors than their record. Saves nothing. */
export async function scanMissingAuthors(op: Operation, onProgress?: Progress, access = new SourceAccess(),
): Promise<ReviewContent> {
  const plans: ItemPlan[] = [];
  let failed = 0;
  await eachItem(op, onProgress, async item => {
    if (!safeGetField(item, "DOI").trim() && !safeGetField(item, "ISBN").trim()) return;
    const { paper, exact, failed: noAnswer } = await findAuthorRecord(item, access);
    if (!paper && noAnswer) failed++;
    // A mistyped identifier, or a search fallback, can lead to another work.
    if (!paper || !titlesAgree(safeGetField(item, "title"), paper.title)) return;

    const base = creatorsOf(item);
    const missing = planMissingAuthors(item, base, base, paper, exact && sameWork(item, paper));
    if (!missing) return;
    if (missing.reason?.startsWith("one of")) {
      // The lists cannot be combined; the database list as a whole is the user's decision.
      delete missing.creatorEdits;
      missing.new = spliceAuthors(base, isAuthorCreator, sourceCreators(paper));
      missing.reason = "replaces the whole author list; one of the item's authors is not in the record";
    }
    plans.push(planFor(item, [missing]));
  });
  return { plans, intro: unanswered(failed) };
}

/** Ask for the scope, then scan and preview. */
export async function runFixerWithUI(): Promise<void> {
  const mainWin = Zotero.getMainWindow();
  if (!mainWin) return;
  const ps = Services.prompt as PromptService;
  const flags = ps.BUTTON_POS_0 * ps.BUTTON_TITLE_IS_STRING +
    ps.BUTTON_POS_1 * ps.BUTTON_TITLE_IS_STRING +
    ps.BUTTON_POS_2 * ps.BUTTON_TITLE_CANCEL;

  const choice = ps.confirmEx(
    mainWin,
    "Fix Creators",
    "Scan library for misidentified creators:\n" +
    "• Corporate names parsed as personal (e.g. 'World Health Organization' split into first/last)\n" +
    "• Name/surname inversions\n" +
    "• Missing authors (CrossRef verification)\n\n" +
    "Every change is shown first. Nothing is written until you apply it.\n\n" +
    "Which items to scan?",
    flags,
    "All Items + CrossRef",
    "All Items (heuristic only)",
    "",
    null as any,
    {} as any,
  );
  if (choice === 2) return;
  const access = new SourceAccess();
  const uses = choice === 0 ? [{ sources: ["CrossRef"], why: "check authors against the DOI record" }] : [];
  if (!consentOrSay(access, "Fix Creators", uses)) return;
  openReview({ tool: "Fix Creators", scan: (op, onProgress) => scanCreators(choice === 0, op, onProgress, access) });
}

/** UI for restoring damaged author lists. */
export async function runAuthorRestoreWithUI(): Promise<void> {
  const mainWin = Zotero.getMainWindow();
  if (!mainWin) return;
  if (!Services.prompt.confirm(mainWin, "Restore Authors",
    "Scan all items with DOI/ISBN for missing/damaged authors, using\n" +
    "CrossRef, Europe PMC, Open Library, and Google Books.\n\n" +
    "Every change is shown first. Nothing is written until you apply it.\n\n" +
    "Start?")) return;
  const access = new SourceAccess();
  if (!consentOrSay(access, "Restore Authors", [
    { sources: ["CrossRef"], why: "compare authors of items with a DOI" },
    { sources: ["OpenLibrary"], why: "compare authors of books with an ISBN (Google Books too)" },
  ], ["CrossRef", "OpenLibrary", "EuropePMC"])) return;
  openReview({ tool: "Restore Authors", scan: (op, onProgress) => scanMissingAuthors(op, onProgress, access) });
}
