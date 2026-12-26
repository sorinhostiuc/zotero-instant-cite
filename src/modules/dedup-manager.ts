/**
 * Dedup / merge manager — fuses multiple Zotero items into one.
 *
 * The user selects 2+ references in the search dialog, from the library or from
 * an online source, picks the one to keep (the master), and we:
 *   1. Fill missing master fields from secondaries (no overwrites)
 *   2. Call Zotero.Items.merge — moves attachments/notes/tags to master,
 *      adds dc:replaces relations, trashes secondaries, and saves everything
 *      in one transaction, the filled fields included
 *
 * An online record is an item that is not saved yet. It only fills gaps, and
 * enters the library when it is the one to keep. The master keeps its item type.
 *
 * The dc:replaces relation is what makes Word docs auto-redirect on Refresh:
 * the CSL processor follows the chain from a trashed item to the new master.
 *
 * Manual override mode — no automatic blocking on author/DOI mismatch.
 * The user is the domain expert; warnings are non-blocking hints only.
 */

import { dropQueuedChanges } from "./change-journal";
import { ensureActive } from "./lifecycle";

/** Fields that are commonly populated and worth reconciling across items. */
const RECONCILE_FIELDS = [
  "DOI", "ISBN", "ISSN", "url", "abstractNote", "publicationTitle",
  "publisher", "place", "edition", "volume", "issue", "pages",
  "journalAbbreviation", "language", "callNumber", "rights",
  "court", "docketNumber", "history", "section", "code",
];

/** They describe the container of a work or its place there, so they mean nothing on another item type. */
const TYPE_BOUND = new Set([
  "ISSN", "publicationTitle", "volume", "issue", "pages", "journalAbbreviation",
  "court", "docketNumber", "history", "section", "code",
]);
/** Types whose pages say where the work stands in its container */
const PARTS = new Set(["journalArticle", "magazineArticle", "newspaperArticle", "conferencePaper", "bookSection", "encyclopediaArticle", "dictionaryEntry"]);

/** Volume, issue, ISSN and the rest mean the same thing on all of these */
const PERIODICALS = new Set(["journalArticle", "magazineArticle", "newspaperArticle"]);
/** They describe a book or report as published, not an article in a periodical */
const PUBLISHED = new Set(["publisher", "place", "edition", "ISBN"]);

const typeName = (item: Zotero.Item) => Zotero.ItemTypes.getName(item.itemTypeID) || "";

function carriesOver(field: string, from: Zotero.Item, to: Zotero.Item): boolean {
  const a = typeName(from), b = typeName(to);
  if (a === b || (PERIODICALS.has(a) && PERIODICALS.has(b))) return true;
  if (PERIODICALS.has(b) && PUBLISHED.has(field)) return false;
  return !TYPE_BOUND.has(field) || (field === "pages" && PARTS.has(a) && PARTS.has(b));
}

/** Heuristic score — higher = better master candidate */
export function scoreItemForMaster(item: Zotero.Item): number {
  let score = 0;

  // Populated fields
  for (const field of RECONCILE_FIELDS) {
    try {
      const val = item.getField(field as any);
      if (val && String(val).trim()) score += 10;
    } catch { /* unsupported field for this item type */ }
  }

  // Title length (more complete title = better)
  const title = item.getField("title") as string;
  if (title && title.length > 20) score += 5;

  // Authors
  const creators = item.getCreators();
  score += Math.min(creators.length, 10) * 3;

  // Attachments (especially PDFs)
  for (const attId of item.getAttachments()) {
    const att = Zotero.Items.get(attId);
    if (!att) continue;
    if (att.attachmentContentType === "application/pdf") score += 30;
    else score += 5;
  }

  // Notes
  score += item.getNotes().length * 4;

  // Tags
  score += item.getTags().length * 2;

  // Collections
  score += item.getCollections().length * 3;

  return score;
}

/** Fill missing fields on master from the first secondary that has them populated. Does not save. */
export function reconcileFields(master: Zotero.Item, secondaries: Zotero.Item[]) {
  for (const field of RECONCILE_FIELDS) {
    let masterVal: string;
    try {
      masterVal = String(master.getField(field as any) || "").trim();
    } catch {
      continue; // field not valid for master's item type
    }
    if (masterVal) continue; // already populated, never overwrite

    for (const sec of secondaries) {
      if (!carriesOver(field, sec, master)) continue;
      try {
        const secVal = String(sec.getField(field as any) || "").trim();
        if (secVal) {
          master.setField(field as any, secVal);
          break;
        }
      } catch { /* not valid for this secondary's type */ }
    }
  }

  // Reconcile creators — if master has none, copy from first secondary that has any
  if (master.getCreators().length === 0) {
    for (const sec of secondaries) {
      const creators = sec.getCreators();
      if (creators.length > 0) {
        for (const c of creators) {
          master.setCreator(master.getCreators().length, c);
        }
        break;
      }
    }
  }

  // Reconcile abstract — same rule via abstractNote already in RECONCILE_FIELDS,
  // but also fill `extra` if master lacks identifier markers (PMID, OpenAlex, etc.)
  let masterExtra = "";
  try { masterExtra = String(master.getField("extra") || ""); } catch { /* */ }
  const added: string[] = [];
  const extraLines = new Set(masterExtra.split("\n").map(l => l.trim()).filter(Boolean));
  for (const sec of secondaries) {
    let secExtra = "";
    try { secExtra = String(sec.getField("extra") || ""); } catch { /* */ }
    for (const line of secExtra.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      // Only copy lines that look like identifier markers ("PMID: 12345", "ECLI: ...")
      if (/^[A-Z][A-Z0-9-]+:\s*\S/.test(t) && !extraLines.has(t)) {
        extraLines.add(t);
        added.push(t);
      }
    }
  }
  if (added.length > 0) {
    try {
      master.setField("extra", [...(masterExtra ? [masterExtra] : []), ...added].join("\n"));
    } catch { /* */ }
  }
}

/**
 * Perform the full merge: reconcile fields → call Zotero.Items.merge.
 * Returns the merged master item. When it throws, nothing was changed: nothing
 * is saved outside the merge transaction and the unsaved values are dropped.
 *
 * The Zotero.Items.merge call:
 * - Adds `dc:replaces` relations from secondaries to master (used by CSL on Refresh)
 * - Moves child attachments/notes from secondaries under master
 * - Adds master to the union of all collections
 * - Trashes the secondaries (NOT permanently deleted)
 *
 * Items without an id are online records: as secondaries they only fill gaps, as
 * master they are saved first and taken out again when the merge fails.
 */
export async function mergeItems(master: Zotero.Item, secondaries: Zotero.Item[]): Promise<Zotero.Item> {
  if (secondaries.length === 0) return master;

  if (secondaries.some(sec => sec.libraryID !== master.libraryID)) {
    throw new Error("Zotero can only merge items of the same library.");
  }
  if ([master, ...secondaries].some(it => it.deleted)) {
    throw new Error("One of the items is in the Trash.");
  }
  ensureActive();

  Zotero.log("[InstantCite] Merging " + secondaries.length + " items into: " + master.getField("title"));

  const saved = secondaries.filter(it => it.id);
  const isNew = !master.id;
  const children = saved.concat(isNew ? [] : master).flatMap(it => [...it.getAttachments(), ...it.getNotes()]);
  try {
    // 1. Fill master gaps from secondaries before merge wipes them
    reconcileFields(master, secondaries);

    // 2. Standard Zotero merge API — collections, tags, children, relations, trash
    const merge = (Zotero.Items as any).merge;
    if (isNew || saved.length === 0) await master.saveTx();
    if (saved.length === 0) {
      // Only online records: the filled fields are all there is to save
    } else if (typeof merge === "function") {
      await merge.call(Zotero.Items, master, saved);
    } else {
      // Fallback: manual relation + trash for older Zotero versions
      Zotero.log("[InstantCite] Zotero.Items.merge unavailable — using manual fallback");
      await (Zotero.DB as any).executeTransaction(() => fallbackMerge(master, saved));
    }
  } catch (e) {
    // The transaction was rolled back; values left in memory would go out with the next edit.
    const touched = isNew ? saved : [master, ...saved];
    for (const it of [...touched, ...children.map(id => Zotero.Items.get(id))]) {
      try { await (it as any)?.reload?.(null, true); } catch (err) {
        Zotero.log("[InstantCite] Reload after a failed merge: " + err);
      }
    }
    for (const it of touched) dropQueuedChanges(it);
    if (isNew && master.id) {
      try { await (master as any).eraseTx(); } catch (err) {
        Zotero.log("[InstantCite] The added item could not be taken out again: " + err);
      }
    }
    throw e;
  }

  Zotero.log("[InstantCite] Merge complete. Master id=" + master.id);
  return master;
}

/** Manual fallback when Zotero.Items.merge is unavailable. Runs in a transaction: all of it or nothing. */
async function fallbackMerge(master: Zotero.Item, secondaries: Zotero.Item[]) {
  const masterURI = Zotero.URI.getItemURI(master);

  for (const sec of secondaries) {
    for (const childId of [...sec.getAttachments(), ...sec.getNotes()]) {
      const child: any = Zotero.Items.get(childId);
      if (!child) continue;
      child.parentID = master.id;
      await child.save();
    }
    for (const collId of sec.getCollections()) master.addToCollection(collId);
    for (const t of sec.getTags()) if (!master.hasTag(t.tag)) master.addTag(t.tag, t.type);

    // Add dc:replaces relation — secondary -> master
    sec.addRelation("dc:replaces", masterURI);
    sec.deleted = true;
    await (sec as any).save();
  }
  await (master as any).save();
}
