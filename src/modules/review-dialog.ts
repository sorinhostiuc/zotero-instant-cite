/**
 * The preview shared by the correction tools: every change with its old value,
 * new value, source and certainty. Only what is ticked here is written, and the
 * result screen offers the journal of the original values.
 */

import {
  applyEntries, creatorName, journalFolder, loadJournal, planRestore, resolvePlan, showValue,
  type ApplyReport, type Journal, type JournalCreator, type JournalData, type JournalEntry,
  type ItemPlan, type PlannedChange,
} from "./change-journal";
import { beginOperation, endOperation, isShutDown, trackWindow, type Operation } from "./lifecycle";

const DIALOG_URL = "chrome://instantcite/content/doifixer.xhtml";
const DIALOG_FEATURES = "chrome,centerscreen,resizable=yes,width=920,height=660";

const LABELS: Record<string, string> = {
  publicationTitle: "Journal", journalAbbreviation: "Journal abbreviation", itemType: "Item type",
  date: "Date", volume: "Volume", issue: "Issue", pages: "Pages", publisher: "Publisher", place: "Place",
  title: "Title", bookTitle: "Book title", edition: "Edition", extra: "Extra", creators: "Creators",
};

export interface ReviewContent {
  plans: ItemPlan[];
  /** Said above the list, for example how many items could not be checked. */
  intro?: string;
}

export interface ReviewOptions {
  tool: string;
  /** Runs in the window, before the list. Must not save anything. */
  scan: (op: Operation, onProgress: (done: number, total: number) => void) => ReviewContent | Promise<ReviewContent>;
  /** Runs when something was applied, before the result is shown. */
  onApplied?: (report: ApplyReport) => void | Promise<void>;
  /** The window that asks, when it is not Zotero's main window. */
  parent?: Window;
}

// ─── Ticks, without the window ─────────────────────────────────────────

const canApply = (c: PlannedChange) => c.applicable !== false;

/** What may be ticked without the user looking at it: certain changes only. */
export function defaultTicks(plan: ItemPlan): PlannedChange[] {
  const sure = plan.changes.filter(c => canApply(c) && c.certain);
  return plan.atomic && sure.length !== plan.changes.length ? [] : sure;
}

export function chosenEntries(plans: ItemPlan[], ticked: Set<PlannedChange>): JournalEntry[] {
  return plans.map(p => resolvePlan(p, c => ticked.has(c))).filter((e): e is JournalEntry => !!e);
}

export function describeChange(c: PlannedChange): { label: string; old: string; new: string } {
  if (c.creatorEdits) {
    const base = c.old as JournalCreator[];
    return {
      label: c.creatorEdits.every(e => e.insert) ? "Authors to add" : "Creators",
      old: c.creatorEdits.filter(e => !e.insert).map(e => creatorName(base[e.index])).join("; "),
      new: c.creatorEdits.filter(e => e.creator).map(e => creatorName(e.creator!)).join("; "),
    };
  }
  if (c.field.startsWith("tag:")) {
    return { label: "Tag", old: c.old ? c.field.slice(4) : "", new: c.new ? c.field.slice(4) : "" };
  }
  return { label: LABELS[c.field] ?? c.field, old: showValue(c.old), new: showValue(c.new) };
}

// ─── Window ────────────────────────────────────────────────────────────

export function openReview(options: ReviewOptions): Window | null {
  const parent = (options.parent ?? Zotero.getMainWindow()) as any;
  if (!parent || isShutDown()) return null;
  const win: Window = parent.openDialog(DIALOG_URL, "_blank", DIALOG_FEATURES + (options.parent ? ",dependent" : ""));
  trackWindow(win);
  win.addEventListener("load", () => {
    runReview(win, options).catch(e => Zotero.log("[InstantCite] Review: " + e));
  }, { once: true } as any);
  return win;
}

/**
 * Ask in the preview and wait for the answer. The window closes by itself once
 * everything ticked is saved, and stays open when something was not. It also
 * closes when `wanted` says that nobody waits for the answer any more.
 */
export async function askInReview(options: ReviewOptions, wanted: () => boolean): Promise<void> {
  const win = openReview({
    ...options,
    onApplied: async report => {
      await options.onApplied?.(report);
      const { entries } = report.journal.data;
      if (entries.every(e => e.changes.every(c => c.status === "applied"))) win?.close();
    },
  });
  if (!win) return;
  const pause = () => new Promise(r => setTimeout(r, 100));
  while (!win.closed && wanted()) await pause();
  // Zotero 7 keeps an empty copy of a page whose window is closed while loading.
  for (let i = 0; i < 100 && !win.closed && !win.document.getElementById("doifix-apply"); i++) await pause();
  if (!win.closed) win.close();
}

async function runReview(win: Window, { tool, scan, onApplied }: ReviewOptions): Promise<void> {
  const doc = win.document;
  const el = <T extends HTMLElement>(id: string) => doc.getElementById("doifix-" + id) as T;
  const status = el("status");
  const list = el("list");
  const summary = el("summary");
  const bar = el("progress-bar");
  const applyBtn = el<HTMLButtonElement>("apply");
  const cancelBtn = el<HTMLButtonElement>("cancel");
  const allBtn = el<HTMLButtonElement>("select-all");
  const noneBtn = el<HTMLButtonElement>("select-none");

  doc.title = `Instant Cite - ${tool}`;
  doc.querySelector(".dialog-title")!.textContent = doc.title;

  const op = beginOperation();
  let applying = false;
  const close = () => { op.cancelled = true; win.close(); };
  // While saving, Cancel stops after the current item and shows what was done.
  const cancel = () => { if (applying) op.cancelled = true; else close(); };
  cancelBtn.addEventListener("click", cancel);
  el("close").addEventListener("click", close);
  win.addEventListener("keydown", e => { if (e.key === "Escape") cancel(); });
  win.addEventListener("unload", () => { op.cancelled = true; endOperation(op); }, { once: true } as any);

  let content: ReviewContent;
  try {
    content = await scan(op, (done, all) => {
      if (op.cancelled) return;
      bar.style.width = `${Math.round((done / all) * 100)}%`;
      status.textContent = `Checking the library, nothing is changed yet… ${done} / ${all}`;
    });
  } catch (e: any) {
    if (!op.cancelled) status.textContent = `Scan failed: ${e?.message ?? e}`;
    return;
  }
  if (op.cancelled) return;
  const { plans, intro } = content;

  const ticked = new Set<PlannedChange>(plans.flatMap(defaultTicks));
  const boxes: Array<{ box: HTMLInputElement; row: HTMLElement; covers: PlannedChange[] }> = [];
  const total = plans.reduce((n, p) => n + p.changes.length, 0);
  const uncertain = plans.reduce((n, p) => n + p.changes.filter(c => canApply(c) && !c.certain).length, 0);
  const locked = total - plans.reduce((n, p) => n + p.changes.filter(canApply).length, 0);

  const refresh = () => {
    for (const { box, row, covers } of boxes) {
      box.checked = covers.every(c => ticked.has(c));
      if (row.classList.contains("doifix-row")) row.classList.toggle("selected", covers.some(c => ticked.has(c)));
    }
    summary.textContent = `${ticked.size} of ${total} change(s) selected`
      + (uncertain ? ` · ${uncertain} uncertain, tick one by one` : "")
      + (locked ? ` · ${locked} for information only` : "");
    applyBtn.disabled = ticked.size === 0;
  };
  const addBox = (parent: HTMLElement, row: HTMLElement, covers: PlannedChange[]) => {
    const box = doc.createElement("input");
    box.type = "checkbox";
    box.className = "doifix-check";
    box.addEventListener("change", () => {
      for (const c of covers) { if (box.checked) ticked.add(c); else ticked.delete(c); }
      refresh();
    });
    parent.appendChild(box);
    boxes.push({ box, row, covers });
  };

  status.textContent = [intro, plans.length ? `Review ${total} change(s) in ${plans.length} item(s). Nothing is written until you click Apply.` : ""]
    .filter(Boolean).join(" ");
  if (plans.length === 0) empty(doc, list, "Nothing to change.");

  for (let i = 0; i < plans.length; i++) {
    list.appendChild(planRow(doc, plans[i], addBox));
    if (i % 200 === 199) {
      await new Promise(r => setTimeout(r, 0));
      if (op.cancelled) return;
    }
  }
  bar.style.width = "100%";
  allBtn.addEventListener("click", () => {
    for (const c of plans.flatMap(defaultTicks)) ticked.add(c);
    refresh();
  });
  noneBtn.addEventListener("click", () => { ticked.clear(); refresh(); });
  allBtn.title = "Uncertain changes are not included";
  refresh();
  if (!plans.length) { allBtn.disabled = noneBtn.disabled = true; cancelBtn.textContent = "Close"; summary.textContent = ""; }

  applyBtn.addEventListener("click", () => {
    if (applying) return;
    applying = true;
    const entries = chosenEntries(plans, ticked);
    for (const b of [applyBtn, allBtn, noneBtn]) b.disabled = true;
    for (const { box } of boxes) box.disabled = true;
    bar.style.width = "0%";
    status.textContent = "Applying…";
    void (async () => {
      let report: ApplyReport;
      try {
        report = await applyEntries(tool, entries, op, (done, all) => {
          if (win.closed) return;
          bar.style.width = `${Math.round((done / all) * 100)}%`;
          status.textContent = `Applying… ${done} / ${all}`;
        });
      } catch (e: any) {
        applying = false;
        if (!win.closed) { status.textContent = String(e?.message ?? e); cancelBtn.textContent = "Close"; }
        return;
      }
      applying = false;
      try { await onApplied?.(report); } catch (e) { Zotero.log("[InstantCite] Review: " + e); }
      if (win.closed || isShutDown()) return;

      const changes = entries.flatMap(e => e.changes);
      const applied = changes.filter(c => c.status === "applied").length;
      status.textContent = report.cancelled ? "Cancelled. Nothing more is saved." : "Done.";
      summary.textContent = `${applied} change(s) applied · ${changes.length - applied} skipped`;
      list.textContent = "";
      for (const entry of entries) list.appendChild(resultRow(doc, entry));
      addJournalButtons(win, report.journal);
      cancelBtn.textContent = "Close";
    })();
  });
}

function planRow(
  doc: Document, plan: ItemPlan,
  addBox: (parent: HTMLElement, row: HTMLElement, covers: PlannedChange[]) => void,
): HTMLElement {
  const usable = plan.changes.filter(canApply);
  const row = div(doc, "doifix-row" + (usable.length ? "" : " readonly"));
  const wholeItem = plan.atomic ? (usable.length === plan.changes.length ? usable : []) : defaultTicks(plan);
  if (wholeItem.length) addBox(row, row, wholeItem);

  const body = div(doc, "doifix-body");
  body.appendChild(div(doc, "doifix-title", plan.title));
  if (plan.note) body.appendChild(div(doc, "doifix-line", plan.note));
  for (const c of plan.changes) {
    const line = div(doc, "doifix-line doifix-field");
    if (!plan.atomic && canApply(c)) addBox(line, line, [c]);
    const text = doc.createElement("span");
    const shown = describeChange(c);
    text.append(`${shown.label}: `, ...(shown.old || shown.label !== "Authors to add"
      ? [span(doc, "doifix-old", shown.old || "(empty)"), " → "] : []),
      shown.new ? span(doc, "doifix-new", shown.new) : span(doc, "doifix-removed", "(removed)"),
      ` · ${c.source}`);
    const kind = !canApply(c) ? "not applied" : c.certain ? "certain" : "uncertain";
    text.appendChild(span(doc, `doifix-badge doifix-badge-${{ "not applied": "dead", certain: "certain", uncertain: "malformed" }[kind]}`, kind));
    if (c.reason) text.append(` ${c.reason}`);
    line.appendChild(text);
    body.appendChild(line);
  }
  row.appendChild(body);
  return row;
}

function resultRow(doc: Document, entry: JournalEntry): HTMLElement {
  const row = div(doc, "doifix-row readonly");
  const body = div(doc, "doifix-body");
  body.appendChild(div(doc, "doifix-title", entry.title));
  for (const c of entry.changes) {
    const { label, old, new: value } = describeChange({ ...c, new: c.applied ?? c.new, source: "", certain: true });
    body.appendChild(c.status === "applied"
      ? div(doc, "doifix-line", `${label}: ${old || "(empty)"} → ${value || "(removed)"}`)
      : div(doc, "doifix-line doifix-removed", `${label}: not changed. ${c.message ?? ""}`));
  }
  row.appendChild(body);
  return row;
}

/** Export and restore, on the result screen of every tool that keeps a journal. */
export function addJournalButtons(win: Window, journal: Journal): void {
  const doc = win.document;
  const actions = doc.querySelector(".doifix-actions")!;
  const status = doc.getElementById("doifix-status")!;
  const add = (id: string, label: string, run: () => Promise<void>) => {
    const button = doc.createElement("button");
    button.id = "doifix-" + id;
    button.className = "doifix-btn";
    button.textContent = label;
    button.addEventListener("click", () => {
      run().catch(e => { if (!win.closed) status.textContent = `${label} failed: ${e?.message ?? e}`; });
    });
    actions.insertBefore(button, actions.firstChild);
  };
  for (const id of ["apply", "select-all", "select-none"]) doc.getElementById("doifix-" + id)!.style.display = "none";
  status.textContent += ` Original values: ${journal.path}`;
  add("restore", "Restore originals…", async () => { openRestore(await loadJournal(journal.path)); });
  add("export", "Export journal…", async () => {
    const path = await pickFile(win, "Export journal", true, journal.path.split(/[\\/]/).pop());
    if (!path) return;
    await Zotero.File.putContentsAsync(path, JSON.stringify(journal.data, null, 2));
    status.textContent = `Journal exported to ${path}`;
  });
}

export function openRestore(data: JournalData): Window | null {
  const made = data.createdItems.map(i => `"${i.title}"`).join(", ");
  return openReview({
    tool: "Restore from Journal",
    scan: () => ({
      plans: planRestore(data),
      intro: made ? `References added by ${data.tool} stay in the library: ${made}.` : undefined,
    }),
  });
}

/** Tools menu: pick a journal, from the journal folder or an exported one. */
export async function runRestoreWithUI(): Promise<void> {
  const mainWin = Zotero.getMainWindow() as any;
  if (!mainWin) return;
  const path = await pickFile(mainWin, "Restore from journal", false);
  if (!path || isShutDown()) return;
  try {
    openRestore(await loadJournal(path));
  } catch (e: any) {
    Services.prompt.alert(mainWin, "Restore from Journal", String(e?.message ?? e));
  }
}

async function pickFile(win: Window, title: string, save: boolean, name?: string): Promise<string | null> {
  const { FilePicker } = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
  const picker = new FilePicker();
  picker.init(win, title, save ? picker.modeSave : picker.modeOpen);
  picker.appendFilter("Journal", "*.json");
  if (name) { picker.defaultString = name; picker.defaultExtension = "json"; }
  if (!save) {
    try { picker.displayDirectory = journalFolder(); } catch { /* no journal yet */ }
  }
  return (await picker.show()) === picker.returnCancel ? null : picker.file;
}

function div(doc: Document, className: string, text = ""): HTMLElement {
  const node = doc.createElement("div");
  node.className = className;
  node.textContent = text;
  return node;
}

function span(doc: Document, className: string, text: string): HTMLElement {
  const node = doc.createElement("span");
  node.className = className;
  node.textContent = text;
  return node;
}

function empty(doc: Document, list: Element, text: string): void {
  list.appendChild(div(doc, "doifix-empty", text));
}
