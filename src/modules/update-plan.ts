/** AutoUpdate Library: from a database record to proposed changes, and the unfinished run kept on disk. */

import type { PaperResult } from "./api/types";
import { journalFile, planFor, readValue, showValue, type ItemPlan, type PlannedChange } from "./change-journal";
import { sameDoi } from "./utils/doi";
import { coversPages, expandPages, recordType, TYPE_BOUND, typeWarning, UNKNOWN_TYPE, yearAgrees } from "./utils/match";

export interface MatchResult {
  paper: PaperResult | null;
  source: string;
  matchedBy: "doi" | "pmid" | "isbn" | "title";
  lookup?: "ok" | "no-answer" | "not-found" | "contradiction";
  certain?: boolean;
}

const BOOK_FIELDS: Record<string, string> = { publisher: "publisher", place: "place", isbn: "ISBN" };
const ARTICLE_FIELDS: Record<string, string> = {
  volume: "volume", issue: "issue", pages: "pages", issn: "ISSN", journalAbbreviation: "journalAbbreviation",
};

/** ISBN-10 and ISBN-13 of one book share these nine digits. */
export const isbnCores = (raw: string) => raw.replace(/-/g, "").split(/[\s,;]+/)
  .map(s => s.length === 13 ? s.slice(3, 12) : s.slice(0, 9)).filter(s => s.length === 9);

export function isFieldValid(item: any, field: string): boolean {
  const { ItemFields } = Zotero as any;
  return !ItemFields?.isValidForType || !!ItemFields.isValidForType(ItemFields.getID(field), item.itemTypeID);
}

/** What the record would change on the item. Nothing is written here. */
export function planUpdate(item: any, itemType: string, match: MatchResult, verify: boolean): ItemPlan | null {
  const paper = match.paper;
  if (!paper) return null;
  const changes: PlannedChange[] = [];
  const sure = match.certain === true;
  const lookup = match.lookup ?? "ok";
  // A DOI nobody could check says nothing against the values the item has.
  const unchecked = lookup === "no-answer" ? "the item's DOI could not be checked"
    : lookup === "not-found" && readValue(item, "DOI") ? "the item's DOI was not found, which does not prove it wrong" : "";

  const propose = (field: string, value: string, doubt = "", never = "") => {
    if (!isFieldValid(item, field)) return;
    const old = readValue(item, field);
    if (old && !verify) return;
    const locked = never || (old ? unchecked : "");
    const typed = !TYPE_BOUND.has(field) ? ""
      : typeWarning(itemType, recordType(paper)) || (old && !recordType(paper) ? UNKNOWN_TYPE : "");
    const reason = locked || typed || doubt || unchecked || (sure ? "" : "the record may be another work");
    changes.push({
      field, old, new: value, source: match.source, certain: !reason,
      ...(locked ? { applicable: false } : {}), ...(reason ? { reason } : {}),
    });
  };

  for (const [from, field] of Object.entries(itemType === "book" ? BOOK_FIELDS : ARTICLE_FIELDS)) {
    const value = String((paper as any)[from] ?? "").trim();
    const old = String(readValue(item, field));
    if (!value || old.toLowerCase() === value.toLowerCase()) continue;
    if (!old) { propose(field, value); continue; }
    if (field === "pages") {
      if (coversPages(old, value)) continue;
      const onlyFirst = !/[-\u2010-\u2015,]/.test(value) && /[-\u2010-\u2015]/.test(old);
      propose(field, expandPages(value), "", onlyFirst ? "the record has only the first page" : "");
    } else if (field === "ISBN") {
      if (isbnCores(value).some(x => isbnCores(old).includes(x))) continue;
      propose(field, value, "another ISBN can be another edition");
    } else if (field === "ISSN") {
      if (old.toLowerCase().includes(value.toLowerCase())) continue;
      propose(field, value, "a journal has different print and online ISSNs");
    } else {
      propose(field, value, itemType === "book" && match.matchedBy === "title" ? "can be another edition" : "");
    }
  }

  if (verify && paper.year > 0) {
    const date = String(readValue(item, "date"));
    const year = Number(date.match(/\d{4}/)?.[0] ?? 0);
    const several = paper.altYears?.length ? `the databases give ${[paper.year, ...paper.altYears].join(" and ")}` : "";
    if (!date) propose("date", String(paper.year), several);
    else if (!year) propose("date", String(paper.year), "the item has a date without a year");
    else if (!yearAgrees(year, paper)) {
      propose("date", String(paper.year), several, /^\d{4}$/.test(date) ? "" : "a full date is not changed automatically");
    }
  }

  if (verify && itemType === "journalArticle" && paper.journal?.trim()) {
    const journal = paper.journal.trim();
    const old = String(readValue(item, "publicationTitle"));
    if (!old) propose("publicationTitle", journal);
    else if (old.toLowerCase() !== journal.toLowerCase() && old.length > 2 && journal.length > 2) {
      propose("publicationTitle", journal);
    }
  }

  if (paper.doi) {
    const old = String(readValue(item, "DOI"));
    const other = match.matchedBy === "title" ? typeWarning(itemType, recordType(paper)) : "";
    if (!old) propose("DOI", paper.doi, other);
    else if (match.matchedBy === "title" && !sameDoi(old, paper.doi)) {
      propose("DOI", paper.doi, other, lookup === "contradiction" ? "" : "nothing shows that the current DOI is wrong");
    }
  }

  return changes.length > 0 ? planFor(item, changes) : null;
}

export const describe = (c: PlannedChange) =>
  c.old ? `${c.field}: "${showValue(c.old)}" → "${showValue(c.new)}"` : `${c.field}: ${showValue(c.new)}`;

// ─── Unfinished run ────────────────────────────────────────────────────

/** Proposals that were not applied yet, so that a run can go on after a restart. */
export interface PendingRun {
  order: number[];
  cursor: number;
  plans: ItemPlan[];
}

const pendingPath = () => journalFile("pending-autoupdate.json");

export async function loadPending(): Promise<PendingRun | null> {
  try {
    const data = JSON.parse(String(await Zotero.File.getContentsAsync(pendingPath())));
    return Array.isArray(data?.order) && Array.isArray(data.plans) && data.cursor >= 0 ? data : null;
  } catch { return null; /* none */ }
}

export async function savePending(run: PendingRun | null): Promise<void> {
  try {
    if (run) {
      await Zotero.File.createDirectoryIfMissingAsync(journalFile(""));
      await Zotero.File.putContentsAsync(pendingPath(), JSON.stringify(run));
    } else {
      await (Zotero.File as any).removeIfExists(pendingPath());
    }
  } catch (e) {
    Zotero.log("[InstantCite] AutoUpdate progress could not be saved: " + e);
  }
}
