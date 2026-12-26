/**
 * Fix DOIs — library-wide DOI/title concordance repair.
 *
 * Items imported from reference lists routinely carry a DOI that belongs to a
 * different article: the title, authors and journal describe paper A while the
 * DOI resolves to paper B. This sweeps the library for that defect and repairs
 * it without breaking anything downstream:
 *
 * - the DOI is corrected **on the existing item**, so its key never changes and
 *   Word/LibreOffice citations stay linked;
 * - the article the wrong DOI pointed to is saved as a **new item**, because a
 *   wrong DOI is still a real reference somebody meant to cite.
 *
 * `item-updater.ts` performs a broad metadata refresh on hand-picked items.
 * This is the opposite: one field, the whole library, and a hard rule that a
 * failed lookup never licenses a write.
 */

import { refusalMessage, SourceAccess } from "./source-consent";
import {
  DOI_BATCH_SIZE,
  lookupCrossRefDOI,
  lookupCrossRefDOIBatch,
  searchCrossRef,
} from "./api/crossref";
import { searchEuropePMC } from "./api/europepmc";
import { addToZotero } from "./zotero-bridge";
import { titleSimilarity } from "./utils/deduplicator";
import {
  europePmcDoiQuery,
  isWellFormedDoi,
  normalizeDoi,
  sameDoi,
  titlesAgree,
} from "./utils/doi";
import { authorsCompatible, certainMatch, factsOf, isNotFoundError } from "./utils/match";
import { Journal, planFor, readValue, resolvePlan, saveItemChanges, type JournalEntry, type PlannedChange } from "./change-journal";
import { ensureActive, OperationCancelled, type Operation } from "./lifecycle";
import type { PaperResult } from "./api/types";

/** Similarity a title-search hit must reach before it may rewrite a DOI. */
export const TITLE_MATCH_MIN = 0.85;

/** Tag applied to items whose DOI was wrong and whose real DOI we could not find. */
export const REVIEW_TAG = "InstantCite: DOI de verificat";

/** `dead`: every service answered that it does not exist. `unchecked`: at least one could not be asked. */
export type DoiVerdict = "ok" | "mismatch" | "dead" | "unchecked" | "malformed";

export interface DoiFixPlan {
  /** `repair` writes a corrected DOI; `orphan` clears the field instead. */
  kind: "repair" | "orphan";
  oldDoi: string;
  /** The corrected DOI, or null when none was found. */
  newDoi: string | null;
  clearDoi: boolean;
  /** Line appended to Extra so the original value is never silently lost. */
  extraLine: string;
  tags: string[];
  /**
   * The article the old DOI actually pointed to, saved as a new item.
   * Null for a malformed DOI — it never resolved, so there is nothing to save.
   */
  recoverFrom: PaperResult | null;
}

export interface DoiFinding {
  itemId: number;
  title: string;
  verdict: DoiVerdict;
  oldDoi: string;
  /** Title of the record the old DOI resolved to, for display. */
  resolvedTitle: string;
  plan: DoiFixPlan | null;
  /** The correct DOI is proved by title, author and year; anything else needs its own tick. */
  certain?: boolean;
  /** Why it is not certain, or why nothing is proposed. */
  note?: string;
  /** Exactly what the preview shows; the item must still match it when it is applied. */
  entry?: JournalEntry;
}

export interface ApplyOutcome {
  itemId: number;
  title: string;
  /** What happened to the source item. */
  repaired: "doi-corrected" | "doi-cleared";
  newDoi: string | null;
  /** Title of the recovered reference, if one was created. */
  createdTitle: string | null;
  /** True when the recovered article was already in the library. */
  alreadyPresent: boolean;
  error?: string;
  /** Set when the item itself was left as it was. */
  skipped?: string;
}

// ---------------------------------------------------------------------------
// Pure decision logic — no Zotero, no HTTP. This is what the tests exercise.
// ---------------------------------------------------------------------------

/**
 * Does this DOI belong to the article the item describes?
 *
 * A malformed DOI is classified without any lookup: CrossRef 404s on
 * "10.1016/j.pec.2021." while a free-text search matches hundreds of unrelated
 * papers, so a fragment must never be resolved as if it were an identifier.
 *
 * A failed lookup yields `dead`, never `mismatch` — an unreachable API is not
 * evidence that a DOI is wrong.
 */
export function classifyDoiCheck(
  itemTitle: string | undefined | null,
  doi: string | undefined | null,
  resolved: { title?: string } | null,
): DoiVerdict {
  if (!isWellFormedDoi(doi)) return "malformed";
  if (!resolved) return "dead";
  return titlesAgree(itemTitle, resolved.title) ? "ok" : "mismatch";
}

/**
 * Turn a verdict plus whatever the title search found into an action plan.
 * Returns null when nothing should be written.
 */
export function planDoiFix(opts: {
  verdict: DoiVerdict;
  oldDoi: string;
  /** Record the old DOI resolved to. Null for `malformed` and `dead`. */
  resolved: PaperResult | null;
  /** Best title-search hit for the item's own title, or null. */
  titleMatch: PaperResult | null;
}): DoiFixPlan | null {
  const { verdict, titleMatch } = opts;
  if (verdict === "ok" || verdict === "dead" || verdict === "unchecked") return null;

  const oldDoi = normalizeDoi(opts.oldDoi);
  const newDoi = normalizeDoi(titleMatch?.doi);

  // The title search landed back on the DOI we started from. The two sources
  // contradict each other, which means the title comparison was the unreliable
  // one — leave the item alone rather than guess.
  if (newDoi && sameDoi(oldDoi, newDoi)) return null;

  // A malformed DOI never resolved to anything, so there is no article to save.
  const recoverFrom = verdict === "malformed" ? null : opts.resolved;
  const extraLine = `Wrong DOI: ${oldDoi}`;

  if (newDoi) {
    return {
      kind: "repair",
      oldDoi,
      newDoi,
      clearDoi: false,
      extraLine,
      tags: [],
      recoverFrom,
    };
  }

  return {
    kind: "orphan",
    oldDoi,
    newDoi: null,
    clearDoi: true,
    extraLine,
    tags: [REVIEW_TAG],
    recoverFrom,
  };
}

/** Best candidate above `min` similarity to the item's title, or null. */
export function bestTitleMatch(
  title: string,
  candidates: PaperResult[],
  min: number = TITLE_MATCH_MIN,
): PaperResult | null {
  let bestScore = min;
  let best: PaperResult | null = null;
  for (const p of candidates) {
    if (!p?.title || !p?.doi) continue;
    const score = titleSimilarity(title, p.title);
    if (score > bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Zotero field access
// ---------------------------------------------------------------------------

function safeGetField(item: any, field: string): string {
  try {
    return ((item.getField(field) as string) ?? "").toString();
  } catch {
    return "";
  }
}

/**
 * The item's DOI, from the native field or from an `DOI: ...` line in Extra
 * (where item types without a DOI field keep it).
 */
export function readItemDoi(item: any): { doi: string; inExtra: boolean } {
  const field = normalizeDoi(safeGetField(item, "DOI"));
  if (field) return { doi: field, inExtra: false };

  const extra = safeGetField(item, "extra");
  const match = extra.match(/^\s*DOI:\s*(\S+)\s*$/im);
  const fromExtra = normalizeDoi(match?.[1]);
  return { doi: fromExtra, inExtra: !!fromExtra };
}

/** The plan as old and new values: DOI, Extra and tags are saved together or not at all. */
function entryFor(item: any, plan: DoiFixPlan): JournalEntry {
  const { inExtra } = readItemDoi(item);
  const oldExtra = String(readValue(item, "extra"));
  const value = plan.clearDoi ? "" : (plan.newDoi ?? "");
  let extra = oldExtra;
  if (inExtra) {
    extra = (value
      ? extra.replace(/^\s*DOI:\s*\S+\s*$/im, `DOI: ${value}`)
      : extra.replace(/^\s*DOI:\s*\S+\s*$\n?/im, "")).trim();
  }
  if (!extra.split("\n").includes(plan.extraLine)) extra = extra ? `${extra}\n${plan.extraLine}` : plan.extraLine;

  const change = (field: string, old: string, next: string): PlannedChange =>
    ({ field, old, new: next, source: "Fix DOIs", certain: true });
  const changes = [change("extra", oldExtra, extra)];
  if (!inExtra) changes.unshift(change("DOI", String(readValue(item, "DOI")), value));
  for (const tag of plan.tags) {
    if (!readValue(item, "tag:" + tag)) changes.push(change("tag:" + tag, "", "1"));
  }
  return resolvePlan(planFor(item, changes, { atomic: true }), () => true)!;
}

/** Any non-trashed item in the user library carrying this DOI. */
async function findItemByDoi(doi: string): Promise<any | null> {
  const normalized = normalizeDoi(doi);
  if (!normalized) return null;
  try {
    const s = new Zotero.Search();
    (s as WritableSearch).libraryID = Zotero.Libraries.userLibraryID;
    s.addCondition("DOI", "is", normalized);
    const ids = await s.search();
    for (const id of ids) {
      const found = Zotero.Items.get(id);
      if (found && !found.deleted) return found;
    }
  } catch (err) {
    // Not fatal — addToZotero deduplicates by DOI too — but it means the
    // "already in library" report below is unreliable, so say so.
    try { Zotero.log("[InstantCite] doi-fixer: DOI search failed for " + normalized + " — " + err); } catch { /* ignore */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

export interface ScanOptions {
  onProgress?: (done: number, total: number, phase: "resolve" | "search") => void;
  shouldCancel?: () => boolean;
  access?: SourceAccess;
}

interface Candidate {
  item: any;
  itemId: number;
  title: string;
  doi: string;
  inExtra: boolean;
}

/** Every top-level item in the user library that carries a DOI. */
async function collectCandidates(): Promise<Candidate[]> {
  const s = new Zotero.Search();
  (s as WritableSearch).libraryID = Zotero.Libraries.userLibraryID;
  s.addCondition("noChildren", "true" as any);
  const ids = await s.search();

  const candidates: Candidate[] = [];
  for (const id of ids) {
    const item = Zotero.Items.get(id);
    if (!item || item.isNote() || item.isAttachment() || (item as any).deleted) continue;
    const { doi, inExtra } = readItemDoi(item);
    if (!doi) continue;
    candidates.push({
      item,
      itemId: id,
      title: safeGetField(item, "title").trim(),
      doi,
      inExtra,
    });
  }
  return candidates;
}

/** Resolve one DOI on its own: CrossRef first, then Europe PMC. */
async function resolveSingleDoi(
  doi: string, access: SourceAccess,
): Promise<{ record: PaperResult | null; unanswered: boolean }> {
  let unanswered = !access.allows("EuropePMC");
  try {
    const resp = await lookupCrossRefDOI(doi);
    if (resp.results[0]) return { record: resp.results[0], unanswered: false };
  } catch (e) { unanswered ||= !isNotFoundError(e); /* fall through to Europe PMC */ }
  try {
    const resp = await access.gate("EuropePMC", searchEuropePMC)({ query: europePmcDoiQuery(doi), maxResults: 1 });
    if (resp.results[0]) return { record: resp.results[0], unanswered: false };
  } catch (e) { unanswered ||= !isNotFoundError(e); }
  return { record: null, unanswered };
}

const MIN_SEARCH_TITLE = 15;

/** Find the article the item's title describes, so its real DOI can be read off. */
async function findByTitle(
  title: string, creators: any[], access: SourceAccess,
): Promise<{ match: PaperResult | null; unanswered: boolean }> {
  let unanswered = false;
  // Too short to search by: no search was made, so nothing was ruled out
  if (title.length < MIN_SEARCH_TITLE) return { match: null, unanswered: true };
  const query = title.slice(0, 100).replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

  try {
    const resp = await searchCrossRef({ query, maxResults: 5 });
    const best = bestTitleMatch(title, resp.results.filter(r => authorsCompatible(creators, r.authors)));
    if (best) return { match: best, unanswered };
  } catch (e) { unanswered = !isNotFoundError(e); /* try Europe PMC */ }
  try {
    const resp = await access.gate("EuropePMC", searchEuropePMC)({ query, maxResults: 5 });
    const best = bestTitleMatch(title, resp.results.filter(r => authorsCompatible(creators, r.authors)));
    if (best) return { match: best, unanswered: false };
  } catch (e) { unanswered ||= !isNotFoundError(e); }
  return { match: null, unanswered: unanswered || !access.allows("EuropePMC") };
}

/**
 * Scan the whole library and return one finding per item with a DOI problem.
 * Writes nothing — the caller decides what to apply.
 */
export async function scanLibraryForDoiIssues(opts: ScanOptions = {}): Promise<DoiFinding[]> {
  // Without CrossRef every DOI would look dead, so the scan does not run at all
  const access = opts.access ?? new SourceAccess();
  if (!access.allows("CrossRef")) throw new Error(`Nothing was checked: ${refusalMessage(["CrossRef"])}.`);
  const cancelled = () => opts.shouldCancel?.() === true;
  const candidates = await collectCandidates();
  const total = candidates.length;
  Zotero.log(`[InstantCite] DOI fixer: ${total} items carry a DOI`);

  // Phase 1 — resolve. Well-formed DOIs go out in batches; malformed ones are
  // classified without a lookup.
  const resolved = new Map<number, PaperResult | null>();
  const unchecked = new Set<number>();
  const batchable = candidates.filter(c => isWellFormedDoi(c.doi));
  let done = total - batchable.length;
  opts.onProgress?.(done, total, "resolve");

  for (let i = 0; i < batchable.length; i += DOI_BATCH_SIZE) {
    if (cancelled()) return [];
    const chunk = batchable.slice(i, i + DOI_BATCH_SIZE);

    let hits = new Map<string, PaperResult>();
    try {
      hits = await lookupCrossRefDOIBatch(chunk.map(c => c.doi));
    } catch (e) {
      try { Zotero.log("[InstantCite] DOI fixer: batch failed, falling back — " + e); } catch { /* ignore */ }
    }

    for (const c of chunk) {
      const hit = hits.get(c.doi.toLowerCase());
      // Absent from the batch is not proof of absence — confirm one by one.
      const { record, unanswered } = hit ? { record: hit, unanswered: false } : await resolveSingleDoi(c.doi, access);
      resolved.set(c.itemId, record);
      if (unanswered) unchecked.add(c.itemId);
      done++;
    }
    opts.onProgress?.(done, total, "resolve");
  }

  // Phase 2 — for defective items only, find the real article by title.
  const suspects = candidates.filter(c => {
    const verdict = classifyDoiCheck(c.title, c.doi, resolved.get(c.itemId) ?? null);
    return verdict === "mismatch" || verdict === "malformed";
  });
  Zotero.log(`[InstantCite] DOI fixer: ${suspects.length} suspect DOIs, searching by title`);

  const findings: DoiFinding[] = [];
  let searched = 0;
  for (const c of suspects) {
    if (cancelled()) return findings;
    const record = resolved.get(c.itemId) ?? null;
    const verdict = classifyDoiCheck(c.title, c.doi, record);
    const { match: titleMatch, unanswered } = await findByTitle(c.title, c.item.getCreators?.() ?? [], access);
    if (cancelled()) return findings;
    const plan = planDoiFix({ verdict, oldDoi: c.doi, resolved: record, titleMatch });

    if (plan) {
      // Clearing a DOI because a search did not answer would rest on nothing.
      const usable = plan.kind === "repair" || !unanswered;
      const certain = plan.kind === "repair" && certainMatch(factsOf(c.item), titleMatch!, false, true);
      findings.push({
        itemId: c.itemId,
        title: c.title || "Untitled",
        verdict,
        oldDoi: c.doi,
        resolvedTitle: record?.title ?? "",
        plan: usable ? plan : null,
        certain,
        note: !usable ? (c.title.length < MIN_SEARCH_TITLE
            ? "looks wrong, but the title is too short to search for the right one. Left untouched."
            : access.allows("EuropePMC")
            ? "looks wrong, but the search for the right one got no answer. Left untouched, try again later."
            : "looks wrong, but the right one was not found and EuropePMC is switched off. Left untouched.")
          : certain ? undefined
          : plan.kind === "repair" ? "author, year, title or journal do not prove that this is the same article"
          : "the right DOI was not found",
        ...(usable ? { entry: entryFor(c.item, plan) } : {}),
      });
    }
    searched++;
    opts.onProgress?.(searched, suspects.length, "search");
  }

  // Dead DOIs are reported but never repaired — a DOI that resolves nowhere is
  // a data-quality signal, not evidence that it belongs to another article.
  for (const c of candidates) {
    if (classifyDoiCheck(c.title, c.doi, resolved.get(c.itemId) ?? null) !== "dead") continue;
    findings.push({
      itemId: c.itemId,
      title: c.title || "Untitled",
      verdict: unchecked.has(c.itemId) ? "unchecked" : "dead",
      oldDoi: c.doi,
      resolvedTitle: "",
      plan: null,
      ...(unchecked.has(c.itemId)
        ? { note: "could not be checked: a service gave no answer or is switched off. Left untouched." } : {}),
    });
  }

  Zotero.log(`[InstantCite] DOI fixer: ${findings.length} findings`);
  return findings;
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/**
 * Execute one plan.
 *
 * The source item is saved **before** the recovered reference is created. This
 * ordering is load-bearing: `addToZotero` deduplicates by DOI, so if the
 * recovery ran first it would match the source item on the DOI we are trying to
 * move away from and return it instead of creating anything.
 */
export async function applyDoiFixPlan(
  item: any, plan: DoiFixPlan, entry: JournalEntry = entryFor(item, plan), op?: Operation, journal?: Journal,
): Promise<ApplyOutcome> {
  const title = safeGetField(item, "title").trim() || "Untitled";
  const outcome: ApplyOutcome = {
    itemId: item.id,
    title,
    repaired: plan.clearDoi ? "doi-cleared" : "doi-corrected",
    newDoi: plan.newDoi,
    createdTitle: null,
    alreadyPresent: false,
  };

  // 1. Repair the source item, keeping its key so citations stay linked.
  await saveItemChanges(item, entry, op);
  const skipped = entry.changes.filter(c => c.status === "skipped");
  if (skipped.length > 0) {
    outcome.skipped = (skipped.find(c => !c.message?.startsWith("Another change")) ?? skipped[0]).message;
    return outcome;
  }

  // 2. Save the article the wrong DOI actually pointed to.
  if (!plan.recoverFrom) return outcome;

  try {
    const existing = await findItemByDoi(plan.oldDoi);
    if (existing) {
      outcome.alreadyPresent = true;
      outcome.createdTitle = safeGetField(existing, "title").trim() || plan.recoverFrom.title;
      return outcome;
    }

    ensureActive(op);
    const created: any = await addToZotero(plan.recoverFrom, true);
    outcome.createdTitle = plan.recoverFrom.title;
    if (journal) {
      journal.data.createdItems.push({ key: created.key, title: plan.recoverFrom.title });
      // The last write holds this too, and reports a failure
      try { await journal.write(); } catch (e) { Zotero.log("[InstantCite] Journal could not be updated: " + e); }
    }

    // 3. File it alongside the item it was recovered from.
    const collections = (item.getCollections?.() ?? []) as number[];
    if (collections.length > 0) {
      ensureActive(op);
      for (const collectionID of collections) {
        try { created.addToCollection(collectionID); } catch { /* ignore */ }
      }
      await created.saveTx();
    }
  } catch (e: any) {
    // The source item's repair is already committed and stands on its own.
    outcome.error = e instanceof OperationCancelled
      ? (outcome.createdTitle ? "cancelled before it was added to the collections" : "cancelled before the new reference was saved")
      : String(e?.message ?? e);
  }

  return outcome;
}

/** Apply a set of findings. The original values are on disk before the first save. */
export async function applyDoiFindings(
  findings: DoiFinding[], op: Operation, onProgress?: (done: number, total: number) => void,
): Promise<{ outcomes: ApplyOutcome[]; journal: Journal; cancelled: boolean; journalError?: string }> {
  const chosen = findings.filter(f => f.plan && f.entry);
  const journal = new Journal("Fix DOIs", chosen.map(f => f.entry!));
  ensureActive(op);
  try {
    await journal.write();
  } catch (e: any) {
    throw new Error("Nothing was changed: the journal with the original values could not be written ("
      + (e?.message ?? e) + ").");
  }

  const outcomes: ApplyOutcome[] = [];
  let cancelled = false;
  for (const finding of chosen) {
    const plan = finding.plan!;
    const failed = (more: Partial<ApplyOutcome>) => outcomes.push({
      itemId: finding.itemId,
      title: finding.title,
      repaired: plan.clearDoi ? "doi-cleared" : "doi-corrected",
      newDoi: plan.newDoi,
      createdTitle: null,
      alreadyPresent: false,
      ...more,
    });
    const item = Zotero.Items.get(finding.itemId);
    try {
      if (op.cancelled) throw new OperationCancelled();
      if (!item) {
        const message = "The item is no longer in the library.";
        for (const c of finding.entry!.changes) Object.assign(c, { status: "skipped", message });
        failed({ skipped: message });
      } else {
        outcomes.push(await applyDoiFixPlan(item, plan, finding.entry, op, journal));
      }
    } catch (e: any) {
      if (e instanceof OperationCancelled) {
        cancelled = true;
        for (const c of finding.entry!.changes) Object.assign(c, { status: "skipped", message: "Cancelled before this item." });
        failed({ skipped: "Cancelled before this item." });
      } else {
        failed({ skipped: "Not saved: " + String(e?.message ?? e) });
      }
    }
    onProgress?.(outcomes.length, chosen.length);
  }
  let journalError: string | undefined;
  try {
    await journal.write();
  } catch (e: any) {
    journalError = String(e?.message ?? e);
    Zotero.log("[InstantCite] Journal results could not be written: " + e);
  }
  return { outcomes, journal, cancelled, journalError };
}
