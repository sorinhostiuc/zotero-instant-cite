/**
 * AutoUpdate for one item: the changes are worked out on an unsaved copy, shown
 * with the item's real values, and only the accepted ones are journaled and saved.
 */

import { UNKNOWN_TYPE } from "./utils/match";
import type { PaperResult } from "./api/types";
import { zoteroItemToPaperResult } from "./api/zotero-local";
import {
  applyAutoUpdates, findAndMergeUpdates, showPreviewModal, type AutoUpdateResult, type FieldDiff,
} from "./auto-updater";
import {
  applyEntries, planFor, readValue, resolvePlan, sameValue, showValue, type JournalEntry, type PlannedChange,
  checkJournalWritable,
} from "./change-journal";
import { certainCreatorFixes } from "./creator-fixer";
import { ensureActive, type Operation } from "./lifecycle";
import type { AutoUpdateMode } from "./preferences";
import { factsOf } from "./utils/match";
import { askFrom, SourceAccess } from "./source-consent";
import { addToZotero, findExisting } from "./zotero-bridge";

export interface SingleUpdateOutcome {
  status: "none" | "cancelled" | "updated" | "skipped";
  item: any | null;
  /** What changed, one line per field, then what did not. */
  lines: string[];
  applied: number;
  /** Uncertain changes that were left out: "silent" does not write them on its own. */
  heldBack: number;
}

/** Every field in which the copy differs from the item it was made from. */
export function difference(before: any, after: any, source: string): PlannedChange[] {
  const names = new Set<string>(["itemType", ...before.getUsedFields(true), ...after.getUsedFields(true), "creators"]);
  const changes: PlannedChange[] = [];
  for (const field of names) {
    const old = readValue(before, field);
    const value = readValue(after, field);
    if (!sameValue(field, old, value)) changes.push({ field, old, new: value, source, certain: true });
  }
  return changes;
}

/** The accepted fields, written on a copy. */
function draftOf(base: any, result: AutoUpdateResult, fields: Set<string>): any {
  const draft = base.clone();
  if (fields.has("creators")) {
    const fix = resolvePlan(planFor(draft, certainCreatorFixes(draft)), () => true);
    if (fix) draft.setCreators(fix.changes[0].new);
  }
  applyAutoUpdates(draft, result, "preview", fields);
  return draft;
}

/** The rows of the preview, with what the item holds now and what would be written. */
function rowsFor(base: any, result: AutoUpdateResult): FieldDiff[] {
  const rows: FieldDiff[] = [];
  const names = result.diffs.some(d => d.field === "authors");
  // A book's "journal" row writes its publisher: one field, one answer.
  const targets = new Map<FieldDiff, string>();
  for (const diff of result.diffs) {
    const changes = difference(base, draftOf(base, result, new Set([diff.field])), "");
    if (changes.length === 0) continue; // nothing Zotero can store, or the item is already right
    if (changes[0].field === "extra") { rows.push(diff); continue; }
    const oldValue = showValue(changes[0].old);
    // Meant to fill a gap, but the item holds a value the search card did not show.
    const unsaid = !!oldValue && !!diff.unknownType;
    const uncertain = diff.uncertain || (diff.isNew && !!oldValue) || unsaid;
    rows.push({
      ...diff, oldValue, newValue: showValue(changes[0].new), isNew: !oldValue, uncertain,
      ...(unsaid && !diff.warning ? { warning: UNKNOWN_TYPE } : {}),
    });
    targets.set(rows[rows.length - 1], changes[0].field);
  }
  const held = new Set(rows.filter(r => r.uncertain && r.oldValue).map(r => targets.get(r)));
  for (const row of rows) if (targets.has(row) && held.has(targets.get(row))) row.uncertain = true;
  // One row per list: a corrected name and new authors at once would hide each other.
  if (!names && certainCreatorFixes(base).length > 0) {
    const fixed = difference(base, draftOf(base, result, new Set(["creators"])), "")[0];
    if (fixed) {
      rows.push({ field: "creators", oldValue: showValue(fixed.old), newValue: showValue(fixed.new), isNew: false });
    }
  }
  return rows;
}

const describe = (c: { field: string; old: any; new: any }) =>
  `${c.field}: ${showValue(c.old) || "(empty)"} → ${showValue(c.new) || "(removed)"}`;

export async function runSingleUpdate(
  paper: PaperResult, doc: Document, mode: AutoUpdateMode, op: Operation, onReview: () => void,
): Promise<SingleUpdateOutcome> {
  const outcome: SingleUpdateOutcome = { status: "none", item: null, lines: [], applied: 0, heldBack: 0 };
  const known = (paper as any)._zoteroItemId;
  let item: any = (known && Zotero.Items.get(known)) || await findExisting(paper);
  if (item && (item.libraryID !== Zotero.Libraries.userLibraryID || item.deleted)) {
    return { ...outcome, status: "skipped", item, lines: [item.deleted ? "The item is in the Trash." : "The item is in another library."] };
  }

  const access = new SourceAccess(undefined, askFrom(doc.defaultView, () => op.cancelled));
  // The card of a library item also shows what the sources added to it: compared with that, nothing would be missing
  const held = item && known === item.id && paper.sources.length > 1 ? zoteroItemToPaperResult(item) : paper;
  const sought = { ...held, doi: held.doi || paper.doi, pmid: held.pmid || paper.pmid, isbn: held.isbn || paper.isbn };
  const result = await findAndMergeUpdates(sought, item ? factsOf(item) : undefined, access, held);
  ensureActive(op);
  if (result.refused) return { ...outcome, status: "skipped", item, lines: [result.refused] };
  if (result.diffs.length === 0 && !result.legislativeMatch) return outcome;

  // The paper joins the library only when something was accepted.
  let base = item?.clone();
  const ensureItem = async () => {
    if (item) return;
    await checkJournalWritable();
    ensureActive(op);
    item = await addToZotero(paper, true);
    base = item.clone();
  };
  const save = async (fields: Set<string>): Promise<void> => {
    await ensureItem();
    outcome.item = item;
    const changes = difference(base, draftOf(base, result, fields), "AutoUpdate");
    const atomic = changes.some(c => c.field === "itemType");
    const entry = resolvePlan(planFor(item, changes, atomic ? { atomic } : {}), () => true);
    if (!entry) return;
    const report = await applyEntries("AutoUpdate Item", [entry], op);
    note(entry, report.journal.path);
    if (entry.error) throw new Error(entry.error);
    if (report.cancelled) ensureActive(op);
    base = item.clone();
  };
  const note = (entry: JournalEntry, path: string) => {
    for (const c of entry.changes) {
      if (c.status === "applied") outcome.applied++;
      outcome.lines.push(c.status === "applied"
        ? describe({ ...c, new: c.applied ?? c.new }) : `${c.field} not changed: ${c.message ?? ""}`);
    }
    if (outcome.applied) outcome.lines.push(`Original values: ${path}`);
  };

  let rows = item ? rowsFor(base, result) : result.diffs.filter(d => d.field !== "isOpenAccess" && d.field !== "pdfUrl");
  const legislative = !!result.legislativeMatch;
  if (mode === "silent") {
    // Without a question only what is certain; the rest is shown below, not ticked.
    const sure = new Set(rows.filter(r => !r.uncertain).map(r => r.field));
    if (sure.size > 0) await save(sure);
    rows = rows.filter(r => r.uncertain);
  }

  if (rows.length > 0 || legislative) {
    onReview();
    const typeChange = legislative && item
      ? difference(base, draftOf(base, result, new Set(["legislative"])), "").map(describe).join("; ") : "";
    const accepted = await showPreviewModal(
      doc, rows, legislative ? result.legislativeMatch : null, result.legislativeFields, mode, typeChange,
    );
    const left = rows.filter(r => r.uncertain && !accepted?.has(r.field));
    outcome.heldBack = left.length;
    const leftLines = left.map(r => `${r.field} held back, uncertain: ${r.oldValue || "(empty)"} → ${r.newValue}`);
    if (accepted?.size) {
      ensureActive(op);
      await save(accepted);
    } else if (!outcome.applied) {
      return { ...outcome, status: "cancelled", lines: leftLines };
    }
    outcome.lines.push(...leftLines);
  }
  if (outcome.applied) return { ...outcome, status: "updated" };
  return { ...outcome, status: outcome.lines.length > outcome.heldBack ? "skipped" : "none" };
}
