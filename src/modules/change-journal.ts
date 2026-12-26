/**
 * What the correction tools write to the library goes through here: a plan is
 * shown first, exactly the ticked changes are applied, and the original values
 * are on disk before the first save.
 */

import { ensureActive, OperationCancelled, type Operation } from "./lifecycle";

/**
 * Zotero queues tags and the trash flag apart from the other fields, and a
 * reload keeps the queue when the save failed before its own transaction.
 */
export function dropQueuedChanges(item: any) {
  for (const field of ["tags", "deleted"]) item._clearFieldChange?.(field);
}

export interface JournalCreator {
  firstName: string;
  lastName: string;
  fieldMode: number;
  creatorType: string;
}

export type FieldValue = string | JournalCreator[];

/** One step on the creator list, by position in the list the plan was made from. */
export interface CreatorEdit {
  /** Position of the creator to change; with `insert`, the new one goes before it. */
  index: number;
  /** Null removes the creator. */
  creator: JournalCreator | null;
  insert?: boolean;
}

export interface PlannedChange {
  /** Zotero field name, "itemType", "creators" or "tag:<name>". */
  field: string;
  old: FieldValue;
  new: FieldValue;
  /** Where the new value comes from. */
  source: string;
  certain: boolean;
  /** False: shown for information, never written. */
  applicable?: boolean;
  /** Why it is not certain or not applicable. */
  reason?: string;
  /** Creator changes that can be ticked one by one; `old` is then the whole current list. */
  creatorEdits?: CreatorEdit[];
}

export interface ItemPlan {
  itemId: number;
  key: string;
  libraryID: number;
  title: string;
  changes: PlannedChange[];
  /** All changes of the item or none (an item type change moves other fields). */
  atomic?: boolean;
  /** The user picked this very item, so it may be in a group library. */
  anyLibrary?: boolean;
  note?: string;
}

export interface JournalChange {
  field: string;
  old: FieldValue;
  new: FieldValue;
  source?: string;
  status?: "applied" | "skipped";
  /** The value Zotero stored, which can differ from `new` (ISBN hyphens). */
  applied?: FieldValue;
  message?: string;
}

export interface JournalEntry {
  itemId: number;
  key: string;
  libraryID: number;
  title: string;
  atomic?: boolean;
  anyLibrary?: boolean;
  changes: JournalChange[];
  error?: string;
}

export interface JournalData {
  format: "instantcite-journal";
  version: 1;
  tool: string;
  created: string;
  entries: JournalEntry[];
  /** References a tool added; a restore lists them but never deletes them. */
  createdItems: Array<{ key: string; title: string }>;
}

const FOLDER = "instantcite-journal";

// ─── Values ────────────────────────────────────────────────────────────

export function normalizeCreator(c: any): JournalCreator {
  const type = c.creatorType
    || (c.creatorTypeID !== undefined ? Zotero.CreatorTypes.getName(c.creatorTypeID) : "")
    || "author";
  const single = c.fieldMode === 1;
  return {
    firstName: single ? "" : String(c.firstName ?? "").trim().normalize(),
    lastName: String(c.lastName ?? "").trim().normalize(),
    fieldMode: single ? 1 : 0,
    creatorType: String(type),
  };
}

export function creatorsOf(item: any): JournalCreator[] {
  return (item.getCreators?.() ?? []).map(normalizeCreator);
}

export function creatorName(c: JournalCreator): string {
  const name = c.fieldMode === 1 ? c.lastName : [c.lastName, c.firstName].filter(Boolean).join(", ");
  return c.creatorType === "author" ? name : `${name} (${c.creatorType})`;
}

export function readValue(item: any, field: string): FieldValue {
  if (field === "itemType") return String(item.itemType ?? Zotero.ItemTypes.getName(item.itemTypeID));
  if (field === "creators") return creatorsOf(item);
  if (field.startsWith("tag:")) {
    return (item.getTags?.() ?? []).some((t: any) => t.tag === field.slice(4)) ? "1" : "";
  }
  try { return String(item.getField(field) ?? "").trim(); } catch { return ""; /* not on this type */ }
}

function writeValue(item: any, field: string, value: FieldValue): void {
  if (field === "itemType") {
    item.setType(Zotero.ItemTypes.getID(value as string));
  } else if (field === "creators") {
    const list = value as JournalCreator[];
    for (let i = item.getCreators().length - 1; i >= list.length; i--) item.removeCreator(i);
    list.forEach((c, i) => item.setCreator(i, { ...c }));
  } else if (field.startsWith("tag:")) {
    if (value) item.addTag(field.slice(4));
    else item.removeTag(field.slice(4));
  } else {
    item.setField(field, value);
  }
}

export function sameValue(field: string, a: FieldValue, b: FieldValue): boolean {
  if (typeof a !== "string" || typeof b !== "string") return JSON.stringify(a) === JSON.stringify(b);
  const clean = (s: string) => {
    const t = s.trim().normalize();
    return field === "ISBN" ? t.replace(/[-\s]/g, "") : t;
  };
  return clean(a) === clean(b);
}

/** Text form of a value, for the preview and the reports. */
export function showValue(value: FieldValue): string {
  return typeof value === "string" ? value : value.map(creatorName).join("; ");
}

// ─── Plans ─────────────────────────────────────────────────────────────

export function planFor(item: any, changes: PlannedChange[], extra: Partial<ItemPlan> = {}): ItemPlan {
  return {
    itemId: item.id,
    key: item.key ?? "",
    libraryID: item.libraryID ?? Zotero.Libraries.userLibraryID,
    title: String(readValue(item, "title")) || "Untitled",
    changes,
    ...extra,
  };
}

function composeCreators(base: JournalCreator[], edits: CreatorEdit[]): JournalCreator[] {
  const out: JournalCreator[] = [];
  for (let i = 0; i <= base.length; i++) {
    for (const e of edits) if (e.insert && e.index === i) out.push(e.creator!);
    if (i === base.length) break;
    const edit = edits.find(e => !e.insert && e.index === i);
    if (!edit) out.push(base[i]);
    else if (edit.creator) out.push(edit.creator);
  }
  return out;
}

/** The ticked changes of a plan as concrete old and new values. */
export function resolvePlan(plan: ItemPlan, chosen: (c: PlannedChange) => boolean): JournalEntry | null {
  const usable = plan.changes.filter(c => c.applicable !== false);
  let picked = usable.filter(chosen);
  if (plan.atomic && picked.length !== plan.changes.length) picked = [];
  if (picked.length === 0) return null;

  const changes: JournalChange[] = [];
  const edits = picked.filter(c => c.creatorEdits);
  if (edits.length > 0) {
    const base = edits[0].old as JournalCreator[];
    changes.push({
      field: "creators",
      old: base,
      new: composeCreators(base, edits.flatMap(c => c.creatorEdits!)),
      source: [...new Set(edits.map(c => c.source))].join("; "),
    });
  }
  for (const c of picked) {
    if (!c.creatorEdits) changes.push({ field: c.field, old: c.old, new: c.new, source: c.source });
  }
  return {
    itemId: plan.itemId, key: plan.key, libraryID: plan.libraryID, title: plan.title,
    ...(plan.atomic ? { atomic: true } : {}),
    ...(plan.anyLibrary ? { anyLibrary: true } : {}),
    changes,
  };
}

// ─── Journal file ──────────────────────────────────────────────────────

export class Journal {
  data: JournalData;
  path = "";

  constructor(tool: string, entries: JournalEntry[], private stamp = new Date()) {
    this.data = {
      format: "instantcite-journal", version: 1, tool,
      created: stamp.toISOString(), entries, createdItems: [],
    };
  }

  async write(): Promise<void> {
    if (!this.path) {
      await Zotero.File.createDirectoryIfMissingAsync(journalFolder());
      const name = `${this.stamp.toISOString().replace(/[:.]/g, "-")}-${this.data.tool.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
      this.path = joinPath(journalFolder(), `${name}-${Math.random().toString(36).slice(2, 6)}.json`);
    }
    await Zotero.File.putContentsAsync(this.path, JSON.stringify(this.data, null, 2));
  }
}

/** Fails when no journal could be written: checked before a tool adds an item to the library. */
export async function checkJournalWritable(): Promise<void> {
  try {
    await Zotero.File.createDirectoryIfMissingAsync(journalFolder());
    const probe = journalFile("write-test.tmp");
    await Zotero.File.putContentsAsync(probe, "");
    try { await IOUtils.remove(probe); } catch { /* an empty file does no harm */ }
  } catch (e: any) {
    throw new Error("Nothing was changed: the journal with the original values could not be written ("
      + (e?.message ?? e) + ").");
  }
}

function joinPath(folder: string, name: string): string {
  return folder + (folder.includes("\\") ? "\\" : "/") + name;
}

export function journalFolder(): string {
  return joinPath((Zotero as any).DataDirectory.dir, FOLDER);
}

export function journalFile(name: string): string {
  return name ? joinPath(journalFolder(), name) : journalFolder();
}

/** Read and check a journal: it can come from anywhere on the disk. */
export async function loadJournal(path: string): Promise<JournalData> {
  let data: any;
  try {
    data = JSON.parse(String(await Zotero.File.getContentsAsync(path)));
  } catch (e) {
    throw new Error("The file is not a readable journal: " + ((e as any)?.message ?? e));
  }
  if (data?.format !== "instantcite-journal" || data.version !== 1 || !Array.isArray(data.entries)) {
    throw new Error("The file is not an Instant Cite journal.");
  }
  const isValue = (field: string, v: unknown) => field === "creators"
    ? Array.isArray(v) && v.every(c => c && typeof c.lastName === "string" && typeof c.creatorType === "string")
    : typeof v === "string";
  for (const entry of data.entries) {
    const ok = entry && typeof entry.key === "string" && entry.key && Array.isArray(entry.changes)
      && entry.changes.every((c: any) => c && isKnownField(c.field) && isValue(c.field, c.old) && isValue(c.field, c.new)
        && (c.applied === undefined || isValue(c.field, c.applied)));
    if (!ok) throw new Error("The journal holds an entry that cannot be read; nothing was restored.");
  }
  if (!Array.isArray(data.createdItems)) data.createdItems = [];
  return data as JournalData;
}

function isKnownField(field: unknown): boolean {
  if (typeof field !== "string") return false;
  if (field === "itemType" || field === "creators" || /^tag:./.test(field)) return true;
  // Primary data such as key or version is not in this table.
  return !!Zotero.ItemFields.getID(field);
}

// ─── Saving ────────────────────────────────────────────────────────────

/** Why the add-on's tools must leave an item alone, or "". */
function refusal(item: any, anyLibrary = false): string {
  if (!item) return "The item is no longer in the library.";
  if (!anyLibrary && item.libraryID !== undefined && item.libraryID !== Zotero.Libraries.userLibraryID) {
    return "The item is in another library.";
  }
  return item.deleted ? "The item is in the Trash." : "";
}

/**
 * Apply one entry and save. A field whose value is no longer the previewed one
 * is skipped and says so. Throws when nothing could be saved.
 */
export async function saveItemChanges(item: any, entry: JournalEntry, op?: Operation): Promise<void> {
  const why = refusal(item, entry.anyLibrary);
  if (why) {
    for (const c of entry.changes) Object.assign(c, { status: "skipped", message: why });
    return;
  }
  const todo: JournalChange[] = [];
  for (const c of entry.changes) {
    const now = readValue(item, c.field);
    if (sameValue(c.field, now, c.old)) { todo.push(c); continue; }
    c.status = "skipped";
    c.message = sameValue(c.field, now, c.new)
      ? "Already has this value."
      : `Changed since the preview, now "${showValue(now)}".`;
  }
  if (entry.atomic && todo.length < entry.changes.length) {
    for (const c of todo) Object.assign(c, { status: "skipped", message: "Another change of this item could not be applied." });
    return;
  }
  if (todo.length === 0) return;

  ensureActive(op);
  try {
    // A new item type empties the fields it lacks, so it goes first.
    for (const c of [...todo].sort((a, b) => Number(b.field === "itemType") - Number(a.field === "itemType"))) {
      writeValue(item, c.field, c.new);
    }
    await item.saveTx();
  } catch (e: any) {
    // Unsaved values left on the item would go out with the user's next edit.
    try { await item.reload?.(null, true); } catch { /* Zotero reloads after a failed save too */ }
    dropQueuedChanges(item);
    entry.error = String(e?.message ?? e);
    for (const c of todo) Object.assign(c, { status: "skipped", message: "Not saved: " + entry.error });
    throw e;
  }
  for (const c of todo) {
    c.status = "applied";
    c.applied = readValue(item, c.field);
  }
}

export function findJournalItem(entry: { itemId: number; key: string; libraryID: number }): any {
  if (entry.key && entry.libraryID !== undefined) {
    return Zotero.Items.getByLibraryAndKey(entry.libraryID, entry.key) || null;
  }
  return Zotero.Items.get(entry.itemId) || null;
}

export interface ApplyReport {
  journal: Journal;
  cancelled: boolean;
}

/** Write the journal, then save item by item. Nothing is saved without a journal on disk. */
export async function applyEntries(
  tool: string,
  entries: JournalEntry[],
  op: Operation,
  onProgress?: (done: number, total: number) => void,
): Promise<ApplyReport> {
  const journal = new Journal(tool, entries);
  ensureActive(op);
  try {
    await journal.write();
  } catch (e: any) {
    throw new Error("Nothing was changed: the journal with the original values could not be written ("
      + (e?.message ?? e) + ").");
  }
  let cancelled = false;
  let done = 0;
  for (const entry of entries) {
    try {
      ensureActive(op);
      await saveItemChanges(findJournalItem(entry), entry, op);
    } catch (e) {
      if (e instanceof OperationCancelled) { cancelled = true; break; }
      Zotero.log(`[InstantCite] ${tool}: item ${entry.key} not saved: ${e}`);
    }
    onProgress?.(++done, entries.length);
    if (done % 20 === 0) await new Promise(r => setTimeout(r, 0));
  }
  if (cancelled) {
    for (const c of entries.flatMap(e => e.changes)) {
      if (!c.status) Object.assign(c, { status: "skipped", message: "Cancelled before this item." });
    }
  }
  try {
    await journal.write();
  } catch (e) {
    // The first version still holds every original value.
    Zotero.log("[InstantCite] Journal results could not be written: " + e);
  }
  return { journal, cancelled };
}

// ─── Restore ───────────────────────────────────────────────────────────

/**
 * The way back, as plans for the same preview. A value edited after the journal
 * was written is not ticked: going back would lose that edit.
 */
export function planRestore(data: JournalData): ItemPlan[] {
  const plans: ItemPlan[] = [];
  for (const entry of data.entries) {
    const written = entry.changes.filter(c => c.status !== "skipped");
    if (written.length === 0) continue;
    const item = findJournalItem(entry);
    const why = refusal(item, entry.anyLibrary);
    if (why) {
      plans.push({
        ...entry, atomic: false, changes: written.map(c => ({
          field: c.field, old: c.applied ?? c.new, new: c.old, source: "journal",
          certain: false, applicable: false, reason: why,
        })),
      });
      continue;
    }
    const changes: PlannedChange[] = [];
    for (const c of written) {
      const now = readValue(item, c.field);
      if (sameValue(c.field, now, c.old)) continue; // original already
      const untouched = sameValue(c.field, now, c.applied ?? c.new);
      changes.push({
        field: c.field, old: now, new: c.old, source: "journal", certain: untouched,
        ...(untouched ? {} : { reason: "edited after the correction" }),
      });
    }
    if (changes.length > 0) plans.push(planFor(item, changes, {
      ...(entry.atomic ? { atomic: true } : {}), ...(entry.anyLibrary ? { anyLibrary: true } : {}),
    }));
  }
  return plans;
}
