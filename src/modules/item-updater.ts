/**
 * AutoUpdate from the item menu: right-click on Zotero items to update them
 * from external databases using DOI or ISBN. Several items are always previewed.
 */

import { consentOrSay, SourceAccess, useFor } from "./source-consent";
import { lookupCrossRefDOI, searchCrossRef } from "./api/crossref";
import { searchEuropePMC } from "./api/europepmc";
import { searchPubMed } from "./api/pubmed";
import { searchOpenLibrary } from "./api/open-library";
import { searchGoogleBooks } from "./api/google-books";
import { isWellFormedDoi, normalizeDoi, sameDoi, titleConflict, titlesAgree } from "./utils/doi";
import { titleSimilarity } from "./utils/deduplicator";
import {
  authorsCompatible, certainMatch, contradicts, expandPages, factsOf, isNotFoundError, mergeAuthorCreators,
  coversPages, spliceAuthors, yearAgrees,
  recordType, TYPE_BOUND, UNKNOWN_TYPE,
} from "./utils/match";
import { isAuthor } from "./creator-fixer";
import { isByline } from "./utils/names";
import type { PaperResult } from "./api/types";
import { applyEntries, planFor, resolvePlan, showValue, type FieldValue, type ItemPlan } from "./change-journal";
import { beginOperation, endOperation, isShutDown, OperationCancelled, type Operation } from "./lifecycle";
import { getAutoUpdateMode } from "./preferences";
import { openReview } from "./review-dialog";
import { difference } from "./single-update";

/** Similarity required before a title search is trusted to re-identify an item. */
const TITLE_MATCH_MIN = 0.85;

/** Only these item types say nothing about the kind of work, so only they are converted. */
const OPEN_TYPES = new Set(["document", "webpage"]);
/** Record types an existing item is never converted to on its own. */
const KEPT_TYPES = new Set(["conferencePaper", "preprint", "report"]);

/** Fields updated per item type */
const JOURNAL_FIELDS: Array<{ paper: string; zotero: string }> = [
  { paper: "volume", zotero: "volume" },
  { paper: "issue", zotero: "issue" },
  { paper: "pages", zotero: "pages" },
  { paper: "issn", zotero: "ISSN" },
  { paper: "journalAbbreviation", zotero: "journalAbbreviation" },
];

const BOOK_FIELDS: Array<{ paper: string; zotero: string }> = [
  { paper: "publisher", zotero: "publisher" },
  { paper: "place", zotero: "place" },
];

function getItemTypeName(item: any): string {
  try {
    return Zotero.ItemTypes.getName(item.itemTypeID);
  } catch {
    return String(item.itemTypeID || "");
  }
}

function safeGetField(item: any, field: string): string {
  try {
    return ((item.getField(field) as string) ?? "").toString();
  } catch (err) {
    try { Zotero.log("[InstantCite] getField('" + field + "') skipped: " + err); } catch { /* ignore */ }
    return "";
  }
}

function safeSetField(item: any, field: string, value: string): boolean {
  try {
    item.setField(field, value);
    return true;
  } catch (err) {
    try { Zotero.log("[InstantCite] setField('" + field + "') skipped: " + err); } catch { /* ignore */ }
    return false;
  }
}

function isKnownItemType(itemType: string): boolean {
  try {
    return !!Zotero.ItemTypes.getID(itemType);
  } catch {
    return false;
  }
}

function changeItemType(item: any, targetType: string): boolean {
  if (!targetType || !isKnownItemType(targetType)) return false;
  try {
    item.setType(Zotero.ItemTypes.getID(targetType));
    return true;
  } catch (err) {
    try { Zotero.log("[InstantCite] setType('" + targetType + "') skipped: " + err); } catch { /* ignore */ }
    return false;
  }
}

function getFieldMapForType(itemType: string): Array<{ paper: string; zotero: string }> {
  if (itemType === "book") return BOOK_FIELDS;
  if (itemType === "journalArticle") return JOURNAL_FIELDS;
  return [];
}

/** Best candidate above `min` similarity to the item's title, or null. */
function bestTitleMatch(title: string, candidates: PaperResult[], min: number): PaperResult | null {
  let bestScore = min;
  let best: PaperResult | null = null;
  for (const p of candidates) {
    if (!p?.title) continue;
    const score = titleSimilarity(title, p.title);
    if (score > bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return best;
}

function updateFieldIfChanged(
  item: any,
  changes: string[],
  zoteroField: string,
  displayName: string,
  newValue: unknown,
  /** Set when the record does not show it is the item's type: a filled value then stays. */
  held?: string[],
) {
  let paperVal = (newValue ?? "").toString().trim();
  if (!paperVal) return;
  if (zoteroField === "pages") paperVal = expandPages(paperVal);

  const itemVal = safeGetField(item, zoteroField).trim();
  if (!itemVal) {
    if (safeSetField(item, zoteroField, paperVal)) changes.push(`+ ${displayName}: ${paperVal}`);
  } else if (itemVal.toLowerCase() !== paperVal.toLowerCase()
    && !(zoteroField === "pages" && coversPages(itemVal, paperVal))) {
    if (held && TYPE_BOUND.has(zoteroField)) held.push(`${displayName} "${paperVal}"`);
    else if (safeSetField(item, zoteroField, paperVal)) changes.push(`± ${displayName}: "${itemVal}" → "${paperVal}"`);
  }
}

/**
 * Update a single Zotero item from external databases.
 * Returns list of changes made (empty if nothing to update).
 * The menu passes an unsaved copy and its own `save`, which only takes note.
 */
export async function updateSingleItem(
  item: any, save: () => Promise<unknown> = () => item.saveTx(), access = new SourceAccess(),
): Promise<string[]> {
  const doiLookup = access.gate("CrossRef", lookupCrossRefDOI);
  const crossRefSearch = access.gate("CrossRef", searchCrossRef);
  const europePmc = access.gate("EuropePMC", searchEuropePMC);
  const pubMed = access.gate("PubMed", searchPubMed);
  const openLibrary = access.gate("OpenLibrary", searchOpenLibrary);
  const googleBooks = access.gate("GoogleBooks", searchGoogleBooks);
  const doi = normalizeDoi(safeGetField(item, "DOI"));
  const isbn = safeGetField(item, "ISBN").trim();
  const extra = safeGetField(item, "extra");
  const pmid = (extra.match(/PMID:\s*(\d+)/)?.[1] || "").trim();
  const title = safeGetField(item, "title").trim();
  const originalItemType = getItemTypeName(item);
  let itemType = originalItemType;
  const isBook = itemType === "book";

  if (!doi && !isbn && !pmid && title.length < 15) {
    return ["No DOI, ISBN, or PMID found in this item"];
  }

  // Find matching paper in external databases
  let paper: PaperResult | null = null;
  let source = "";
  /** How the accepted record was identified — only a title match may rewrite the DOI. */
  let matchedBy: "doi" | "pmid" | "isbn" | "title" = "doi";
  /** Records rejected because they describe a different article than this item. */
  const conflicts: string[] = [];
  const facts = factsOf(item);
  /** The DOI resolved to a record that is clearly something else. */
  let contradiction = false;
  /** A lookup got no answer, which says nothing about the identifier. */
  let noAnswer = false;
  const failed = (err: unknown) => { if (!isNotFoundError(err)) noAnswer = true; };

  /**
   * Accept a candidate only if its title agrees with the item's. A record
   * fetched by identifier is authoritative about *its own* article — never
   * about this item, unless the two are the same work.
   */
  const accept = (
    candidate: PaperResult | undefined,
    src: string,
    via: "doi" | "pmid" | "isbn" | "title",
  ): boolean => {
    if (!candidate) return false;
    if (!titlesAgree(title, candidate.title)) {
      conflicts.push(
        `${src} → "${(candidate.title || "?").slice(0, 70)}"` +
        (candidate.doi ? ` (${candidate.doi})` : ""),
      );
      if (via === "doi" && contradicts(facts, candidate)) contradiction = true;
      return false;
    }
    paper = candidate;
    source = src;
    matchedBy = via;
    return true;
  };

  // 1. DOI → CrossRef → Europe PMC
  if (doi && !paper) {
    if (!isWellFormedDoi(doi)) {
      // Truncated reference-list DOI ("10.1016/j.pec.2021."). Looking it up
      // returns hundreds of unrelated papers, so skip straight to the title.
      conflicts.push(`DOI incomplet/malformat în item: "${doi}"`);
    } else {
      try {
        const resp = await doiLookup(doi);
        accept(resp.results[0], "CrossRef", "doi");
      } catch (err) { failed(err); }
      if (!paper) {
        try {
          const resp = await europePmc({ query: doi, maxResults: 3 });
          // Free-text search: only the record carrying this DOI speaks for it.
          const record = resp.results.find(r => sameDoi(r.doi, doi))
            ?? resp.results.find(r => !r.doi && titlesAgree(title, r.title));
          // A record without a DOI was recognised by its title only.
          accept(record, "EuropePMC", record?.doi ? "doi" : "title");
        } catch (err) { failed(err); }
      }
    }
  }

  // 2. PMID → PubMed → Europe PMC
  if (pmid && !paper) {
    try {
      const resp = await pubMed({ query: pmid, maxResults: 3 });
      accept(resp.results[0], "PubMed", "pmid");
    } catch (err) { failed(err); }
    if (!paper) {
      try {
        const resp = await europePmc({ query: pmid, maxResults: 3 });
        accept(resp.results[0], "EuropePMC", "pmid");
      } catch (err) { failed(err); }
    }
  }

  // 3. ISBN → Open Library → Google Books (books only)
  if (isbn && isBook && !paper) {
    try {
      const resp = await openLibrary({ query: isbn, maxResults: 3 });
      accept(resp.results[0], "OpenLibrary", "isbn");
    } catch (err) { failed(err); }
    if (!paper) {
      try {
        const resp = await googleBooks({ query: isbn, maxResults: 3 });
        accept(resp.results[0], "GoogleBooks", "isbn");
      } catch (err) { failed(err); }
    }
  }

  // 4. Title search — the recovery path when the identifiers are wrong,
  //    malformed or absent. A hit here is what lets us fix a bad DOI.
  if (!paper && title.length >= 15) {
    const cleanQuery = title.slice(0, 100).replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
    const keepDoi = !!doi && isWellFormedDoi(doi) && !contradiction;
    const usable = (results: PaperResult[]) => results.filter(r =>
      authorsCompatible(item.getCreators?.(), r.authors) && !titleConflict(title, r.title) && !(keepDoi && r.doi && !sameDoi(doi, r.doi)));
    try {
      const resp = await crossRefSearch({ query: cleanQuery, maxResults: 5 });
      const best = bestTitleMatch(title, usable(resp.results), TITLE_MATCH_MIN);
      if (best) { paper = best; source = "CrossRef (title)"; matchedBy = "title"; }
    } catch { /* */ }
    if (!paper) {
      try {
        const resp = await europePmc({ query: cleanQuery, maxResults: 5 });
        const best = bestTitleMatch(title, usable(resp.results), TITLE_MATCH_MIN);
        if (best) { paper = best; source = "EuropePMC (title)"; matchedBy = "title"; }
      } catch { /* */ }
    }
  }

  if (!paper) {
    const base = `Not found in external databases (DOI:${doi || "none"}, ISBN:${isbn || "none"}, PMID:${pmid || "none"})`
      + (noAnswer ? ". A lookup got no answer, try again later" : "");
    return conflicts.length > 0
      ? [`⚠ Identifier mismatch — nothing applied. ${conflicts.join(" | ")}`, base]
      : [base];
  }

  const proposal = paper as PaperResult;
  if (contradiction && matchedBy === "title" && !certainMatch(facts, proposal, false, true)) {
    return [`⚠ Identifier mismatch — nothing applied. ${conflicts.join(" | ")}`
      + (proposal.doi ? ` | Possible DOI (uncertain, not applied): ${normalizeDoi(proposal.doi)}` : "")];
  }

  // The date has its own guard below; this asks whether it is the same work and identifier.
  const disproved = contradiction || (!!doi && !isWellFormedDoi(doi));
  const doubtful = !certainMatch({ ...facts, fullDate: false }, proposal, matchedBy !== "title", disproved);
  // Nothing from an uncertain match is written: the user has not seen it.
  if (doubtful) {
    return [`⚠ Identifier mismatch — nothing applied. ${source} does not agree surely enough: check title, authors, year and journal`
      + (proposal.doi ? ` | Possible DOI (uncertain, not applied): ${normalizeDoi(proposal.doi)}` : "")
      + (proposal.year ? ` | ${proposal.journal || "?"}, ${proposal.year}` : "")
      + (conflicts.length > 0 ? ` | ${conflicts.join(" | ")}` : "")];
  }

  const changes: string[] = [];
  /** Differences reported to the user but deliberately not applied. */
  const notes: string[] = [];
  const warnings: string[] = conflicts.length > 0
    ? [`⚠ ignored mismatched identifier(s): ${conflicts.join(" | ")}`]
    : [];

  const detectedItemType = recordType(paper).trim();
  // A record of another type than the item's is not certain data: the user decides.
  let conflict = false;
  if (detectedItemType && detectedItemType !== itemType) {
    // Only the record's own item type converts; a stated type just holds filled values back.
    if (OPEN_TYPES.has(itemType) && paper.itemType && !KEPT_TYPES.has(detectedItemType) && changeItemType(item, detectedItemType)) {
      itemType = getItemTypeName(item) || detectedItemType;
      changes.push(`± itemType: ${originalItemType} → ${itemType}`);
    } else if (!OPEN_TYPES.has(itemType) || paper.itemType) {
      conflict = true;
      notes.push(`⚠ record type is ${detectedItemType}, item left as ${itemType}`);
      const offered = (["journal", "publisher", "year", "volume", "issue", "pages"] as const)
        .filter(f => paper![f]).map(f => `${f} "${paper![f]}"`);
      if (offered.length) notes.push(`⚠ not applied from that record: ${offered.join(", ")}`);
    }
  }

  const held = !conflict && detectedItemType !== itemType && originalItemType === itemType ? [] as string[] : undefined;
  const fieldMap = conflict ? [] : getFieldMapForType(itemType);

  // Update journal/book fields
  for (const { paper: pField, zotero: zField } of fieldMap) {
    updateFieldIfChanged(item, changes, zField, zField, (paper as any)[pField], held);
  }

  // Update year
  if (paper.year > 0 && !conflict) {
    const dateStr = safeGetField(item, "date").trim();
    const itemYearMatch = dateStr.match(/(\d{4})/);
    const itemYear = itemYearMatch ? parseInt(itemYearMatch[1], 10) : 0;
    if (itemYear === 0 && paper.year > 0) {
      if (safeSetField(item, "date", String(paper.year))) changes.push(`+ year: ${paper.year}`);
    } else if (itemYear > 0 && !yearAgrees(itemYear, paper)) {
      // Another year inside a full date is not certain: month and day belong to the old one.
      if (held) {
        held.push(`year "${paper.year}"`);
      } else if (dateStr !== String(itemYear)) {
        notes.push(`⚠ year differs (${dateStr} vs ${paper.year}), date kept`);
      } else if (safeSetField(item, "date", String(paper.year))) {
        changes.push(`± year: ${itemYear} → ${paper.year}`);
      }
    }
  }

  // Update journal name
  if (!conflict && itemType === "journalArticle" && paper.journal) {
    updateFieldIfChanged(item, changes, "publicationTitle", "journal", paper.journal, held);
  }

  if (held?.length) {
    const why = detectedItemType ? `record type is ${detectedItemType}` : UNKNOWN_TYPE;
    notes.push(`⚠ not applied (${why}): ${[...new Set(held)].join(", ")}`);
  }

  // DOI: fill when missing, and correct when the item carried one that belongs
  // to a different article. Only a title match licenses a rewrite — a record
  // found *by* the DOI can never disagree with it.
  const paperDoi = normalizeDoi(paper.doi);
  if (paperDoi) {
    // A title alone, on a record of another type, may well be another work.
    if (conflict && matchedBy === "title" && !sameDoi(doi, paperDoi)) {
      notes.push(`⚠ Possible DOI (record of another type, not applied): ${paperDoi}`);
    } else if (!doi) {
      if (safeSetField(item, "DOI", paperDoi)) changes.push(`+ DOI: ${paperDoi}`);
    } else if (matchedBy === "title" && !sameDoi(doi, paperDoi)) {
      if (safeSetField(item, "DOI", paperDoi)) {
        changes.push(`± DOI: "${doi}" → "${paperDoi}" (old DOI pointed to another article)`);
      }
    }
  }

  // Fill ISBN if missing after a type change to book
  if (itemType === "book" && !isbn && paper.isbn) {
    if (safeSetField(item, "ISBN", paper.isbn)) changes.push(`+ ISBN: ${paper.isbn}`);
  }

  // Update authors if Zotero has fewer than paper
  const creators: any[] = item.getCreators?.() || [];
  const ownAuthors = creators.filter(isAuthor);
  const sourceAuthors: any[] = (paper.authors || []).filter(isByline).map(a => ({
    firstName: a.firstName || "",
    lastName: a.lastName || "",
    creatorTypeID: Zotero.CreatorTypes?.getID ? Zotero.CreatorTypes.getID("author") : undefined,
    creatorType: "author",
  }));
  const merged = sourceAuthors.length > ownAuthors.length
    ? mergeAuthorCreators(ownAuthors, creators.filter(c => !isAuthor(c)), sourceAuthors)
    : null;
  if (merged && merged.added.length > 0) {
    try {
      const next = [...ownAuthors, ...merged.added];
      if (merged.authors.every((c, i) => c === next[i]) && merged.authors.length === next.length) {
        for (const c of merged.added) item.setCreator(item.getCreators().length, c);
      } else {
        item.setCreators(spliceAuthors(creators, isAuthor, merged.authors));
      }
      changes.push(`+ authors: ${merged.added.map(c => c.lastName).join(", ")}`);
    } catch (err) {
      try { Zotero.log("[InstantCite] setCreator skipped: " + err); } catch { /* ignore */ }
    }
  }

  if (changes.length > 0) {
    await save();
    changes.unshift(`Updated from ${source}`);
    return [...changes, ...warnings, ...notes];
  }
  if (warnings.length > 0) {
    return [`⚠ Identifier mismatch — no fields applied`, ...warnings, ...notes];
  }
  if (notes.length > 0) return [...notes, `Checked ${source}`];
  return [`Already up to date (checked ${source})`];
}

const TOOL = "AutoUpdate Items";

/** What the databases would change on an item, worked out on a copy. Nothing is saved. */
async function proposeUpdate(item: any, access: SourceAccess): Promise<{ plan: ItemPlan | null; lines: string[] }> {
  const draft = item.clone();
  let changed = false;
  const lines = await updateSingleItem(draft, async () => { changed = true; }, access);
  const source = lines[0]?.replace("Updated from ", "") ?? "";
  const changes = changed ? difference(item, draft, source) : [];
  for (const c of changes) {
    if (c.field === "ISSN" && c.old) {
      Object.assign(c, { certain: false, reason: "a journal has different print and online ISSNs" });
    }
  }
  if (changes.length === 0) return { plan: null, lines };
  const atomic = changes.some(c => c.field === "itemType");
  // Picked by hand, so an item of a group library may be updated too.
  return { plan: planFor(item, changes, { anyLibrary: true, ...(atomic ? { atomic } : {}) }), lines };
}

/** The preview: nothing is written until Apply, and only what is ticked. */
function reviewItems(items: any[], access: SourceAccess): void {
  openReview({
    tool: TOOL,
    scan: async (op, onProgress) => {
      const plans: ItemPlan[] = [];
      let failed = 0;
      for (let i = 0; i < items.length && !op.cancelled; i++) {
        try {
          const { plan } = await proposeUpdate(items[i], access);
          if (plan) plans.push(plan);
        } catch (e) {
          failed++;
          Zotero.log("[InstantCite] AutoUpdate of a selected item failed: " + e);
        }
        onProgress(i + 1, items.length);
      }
      const left = items.length - plans.length - failed;
      const intro = [
        left ? `${left} item(s) skipped or unchanged.` : "",
        failed ? `${failed} item(s) could not be checked.` : "",
      ].filter(Boolean).join(" ");
      return { plans, ...(intro ? { intro } : {}) };
    },
  });
}

const fromTo = (c: { old: FieldValue; new: FieldValue }) =>
  `${c.old.length ? `"${showValue(c.old)}"` : "(empty)"} → "${showValue(c.new)}"`;

/** One paper, written without a preview but with a journal. Returns the message to show. */
async function updateDirectly(item: any, op: Operation, access: SourceAccess): Promise<string> {
  const title = safeGetField(item, "title").slice(0, 50) || "Untitled";
  const { plan, lines } = await proposeUpdate(item, access);
  if (!plan) return "1 item(s) skipped or unchanged.\n" + lines.join("\n");
  // Without a question only what is certain is written; the rest is named.
  const entry = resolvePlan(plan, c => c.certain);
  const heldBack = plan.changes.filter(c => !entry || !c.certain).map(c =>
    `${c.field} held back, ${c.certain ? "it goes together with an uncertain change" : "uncertain"}: ${fromTo(c)}`
    + (c.reason ? ` (${c.reason})` : ""));
  if (!entry) return "Nothing was changed: no certain change was found.\n" + heldBack.join("\n");
  const { journal, cancelled } = await applyEntries(TOOL, [entry], op);
  if (cancelled) throw new OperationCancelled();
  if (entry.error) throw new Error(entry.error);
  const refused = entry.changes.filter(c => c.status !== "applied").map(c => `${c.field} not changed: ${c.message ?? ""}`);
  if (refused.length === entry.changes.length) return "1 item(s) skipped or unchanged.\n" + [...refused, ...heldBack].join("\n");
  const written = entry.changes.filter(c => c.status === "applied")
    .map(c => `${c.field}: ${fromTo({ old: c.old, new: c.applied ?? c.new })}`);
  const notes = lines.slice(1).filter(l => !/^[+±]/.test(l));
  return `Updated 1 item(s):\n  ${title}: ${[...written, ...notes, ...refused, ...heldBack].join("; ")}\n\n`
    + `Original values: ${journal.path}\nTools > Instant Cite - Restore from Journal brings them back.`;
}

/** Handle right-click on Zotero items: update the selected ones from external databases. */
export async function updateSelectedItems(): Promise<void> {
  const mainWin = Zotero.getMainWindow();
  if (!mainWin) return;
  const say = (msg: string) => Services.prompt.alert(mainWin, "AutoUpdate Item", msg);

  // Get selected items from Zotero's item tree
  const selected = Zotero.getActiveZoteroPane()?.getSelectedItems?.() || [];
  if (selected.length === 0) {
    say("No items selected. Right-click on an item in your library first.");
    return;
  }
  const items = selected.filter((i: any) => i && !i.isNote() && !i.isAttachment());
  if (items.length === 0) { say("No items to process."); return; }

  // One question for the whole selection, before anything is contacted
  const access = new SourceAccess();
  const uses = items.flatMap((i: any) => useFor({
    doi: normalizeDoi(safeGetField(i, "DOI")),
    pmid: safeGetField(i, "extra").match(/PMID:\s*(\d+)/)?.[1],
    isbn: safeGetField(i, "ISBN").trim(),
    title: safeGetField(i, "title").trim(),
  }, getItemTypeName(i) === "book"));
  if (!consentOrSay(access, "AutoUpdate Item", uses)) return;

  // Only one paper, and only when the user chose "silent", is written without a question.
  if (items.length > 1 || getAutoUpdateMode() !== "silent") { reviewItems(items, access); return; }

  const op = beginOperation();
  let msg: string;
  try {
    msg = await updateDirectly(items[0], op, access);
  } catch (e: any) {
    msg = `Not updated. Error: ${e?.message ?? e}`;
  } finally {
    endOperation(op);
  }
  if (!isShutDown()) say(msg);
}
