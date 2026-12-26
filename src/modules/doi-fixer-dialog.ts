/**
 * Review dialog for Fix DOIs.
 *
 * A library-wide sweep that both rewrites a field and creates new items is too
 * consequential for a truncated `confirmEx` preview, so every finding is listed
 * with its own checkbox and nothing is written until the user clicks Apply.
 */

import { consentOrSay, SourceAccess } from "./source-consent";
import {
  applyDoiFindings,
  scanLibraryForDoiIssues,
  type ApplyOutcome,
  type DoiFinding,
} from "./doi-fixer";
import { beginOperation, endOperation, trackWindow } from "./lifecycle";
import { addJournalButtons } from "./review-dialog";

const DIALOG_URL = "chrome://instantcite/content/doifixer.xhtml";
const DIALOG_NAME = "instantcite-doifixer";
const DIALOG_FEATURES = "chrome,centerscreen,resizable=yes,width=920,height=660";

type MainWindowWithOpenDialog = Window & { openDialog: (...args: any[]) => Window };

export function openDoiFixerDialog(mainWindow: MainWindowWithOpenDialog, access = new SourceAccess()): Window {
  const win = mainWindow.openDialog(DIALOG_URL, DIALOG_NAME, DIALOG_FEATURES)!;
  trackWindow(win);
  win.addEventListener("load", () => { void runDialog(win, access); }, { once: true } as any);
  return win;
}

async function runDialog(win: Window, access: SourceAccess) {
  const doc = win.document;
  const el = (id: string) => doc.getElementById(id);

  const status = el("doifix-status")!;
  const progressBar = el("doifix-progress-bar") as HTMLElement;
  const list = el("doifix-list")!;
  const summary = el("doifix-summary")!;
  const applyBtn = el("doifix-apply") as HTMLButtonElement;
  const cancelBtn = el("doifix-cancel") as HTMLButtonElement;
  const selectAllBtn = el("doifix-select-all") as HTMLButtonElement;
  const selectNoneBtn = el("doifix-select-none") as HTMLButtonElement;
  const closeBtn = el("doifix-close") as HTMLButtonElement;

  const op = beginOperation();
  let applying = false;
  const close = () => { op.cancelled = true; try { win.close(); } catch { /* ignore */ } };
  // While saving, Cancel stops after the current item and shows what was done.
  cancelBtn.addEventListener("click", () => { if (applying) op.cancelled = true; else close(); });
  closeBtn.addEventListener("click", close);
  win.addEventListener("unload", () => { op.cancelled = true; endOperation(op); }, { once: true } as any);

  // --- Scan ---
  let findings: DoiFinding[] = [];
  try {
    findings = await scanLibraryForDoiIssues({
      access,
      shouldCancel: () => op.cancelled,
      onProgress: (done, total, phase) => {
        if (op.cancelled) return;
        const pct = total > 0 ? Math.round((done / total) * 100) : 0;
        progressBar.style.width = `${pct}%`;
        status.textContent = phase === "resolve"
          ? `Verifying DOIs against CrossRef — ${done} / ${total}`
          : `Searching by title for the real article — ${done} / ${total}`;
      },
    });
  } catch (e: any) {
    if (op.cancelled) return;
    status.textContent = `Scan failed: ${e?.message ?? e}`;
    return;
  }

  if (op.cancelled) return;

  progressBar.style.width = "100%";

  const actionable = findings.filter(f => f.plan);
  const dead = findings.filter(f => !f.plan);
  const unchecked = dead.filter(f => f.verdict !== "dead").length;
  const unresolved = dead.length - unchecked;

  if (actionable.length === 0) {
    status.textContent = "Scan complete.";
    const empty = doc.createElement("div");
    empty.className = "doifix-empty";
    empty.textContent = dead.length > 0
      ? "Nothing to correct." +
        (unresolved > 0 ? ` ${unresolved} DOI(s) could not be resolved at all.` : "") +
        (unchecked > 0 ? ` ${unchecked} DOI(s) could not be checked fully.` : "") + " Listed below."
      : "No wrong DOIs found. Every DOI in the library matches its article.";
    list.appendChild(empty);
    renderDeadRows(doc, list, dead);
    applyBtn.disabled = true;
    summary.textContent = "";
    cancelBtn.textContent = "Close";
    return;
  }

  // --- Review ---
  status.textContent = `Scan complete — ${actionable.length} item(s) with a wrong DOI.`;

  // Only a proved repair is checked by default; the rest are ticked one by one.
  const certain = actionable.filter(f => f.certain);
  const uncertain = actionable.length - certain.length;
  const selected = new Set<number>(certain.map(f => f.itemId));

  const updateSummary = () => {
    const chosen = actionable.filter(f => selected.has(f.itemId));
    const created = chosen.filter(f => f.plan!.recoverFrom).length;
    const cleared = chosen.filter(f => f.plan!.clearDoi).length;
    summary.textContent =
      `${chosen.length} selected — ${chosen.length - cleared} DOI(s) corrected, ` +
      `${cleared} cleared, up to ${created} new reference(s) created` +
      (uncertain > 0 ? ` · ${uncertain} uncertain, tick one by one` : "") +
      (unresolved > 0 ? ` · ${unresolved} unresolvable (not touched)` : "") +
      (unchecked > 0 ? ` · ${unchecked} not checked fully (not touched)` : "");
    applyBtn.disabled = chosen.length === 0;
  };

  const rows = new Map<number, HTMLElement>();
  for (const finding of actionable) {
    const row = buildRow(doc, finding, selected, updateSummary);
    rows.set(finding.itemId, row);
    list.appendChild(row);
  }
  renderDeadRows(doc, list, dead);

  const setAll = (on: boolean) => {
    if (on) for (const finding of certain) selected.add(finding.itemId);
    else selected.clear();
    for (const finding of actionable) {
      const row = rows.get(finding.itemId)!;
      const box = row.querySelector(".doifix-check") as HTMLInputElement;
      box.checked = selected.has(finding.itemId);
      row.classList.toggle("selected", box.checked);
    }
    updateSummary();
  };
  selectAllBtn.addEventListener("click", () => setAll(true));
  selectNoneBtn.addEventListener("click", () => setAll(false));
  selectAllBtn.title = "Uncertain changes are not included";

  updateSummary();

  // --- Apply ---
  applyBtn.addEventListener("click", () => {
    if (applying) return;
    applying = true;
    void (async () => {
      const chosen = actionable.filter(f => selected.has(f.itemId));
      applyBtn.disabled = true;
      selectAllBtn.disabled = true;
      selectNoneBtn.disabled = true;
      status.textContent = `Applying ${chosen.length} fix(es)…`;
      progressBar.style.width = "0%";

      for (const box of list.querySelectorAll(".doifix-check")) (box as HTMLInputElement).disabled = true;
      let result: Awaited<ReturnType<typeof applyDoiFindings>>;
      try {
        result = await applyDoiFindings(chosen, op, (done, total) => {
          if (win.closed) return;
          progressBar.style.width = `${Math.round((done / total) * 100)}%`;
          status.textContent = `Applying… ${done} / ${total}`;
        });
      } catch (e: any) {
        if (!win.closed) { status.textContent = String(e?.message ?? e); cancelBtn.textContent = "Close"; }
        return;
      } finally {
        applying = false;
      }
      if (win.closed) return;

      progressBar.style.width = "100%";
      renderOutcomes(doc, list, status, summary, result.outcomes);
      if (result.cancelled) status.textContent = "Cancelled. Nothing more is saved.";
      addJournalButtons(win, result.journal);
      if (result.journalError) {
        status.textContent += ` The journal file could not be completed (${result.journalError}): export it before closing this window.`;
      }
      cancelBtn.textContent = "Close";
    })();
  });
}

function buildRow(
  doc: Document,
  finding: DoiFinding,
  selected: Set<number>,
  onToggle: () => void,
): HTMLElement {
  const plan = finding.plan!;
  const row = doc.createElement("div");
  row.className = "doifix-row";
  if (selected.has(finding.itemId)) row.classList.add("selected");

  const box = doc.createElement("input") as HTMLInputElement;
  box.type = "checkbox";
  box.className = "doifix-check";
  box.checked = selected.has(finding.itemId);
  box.addEventListener("change", () => {
    if (box.checked) selected.add(finding.itemId);
    else selected.delete(finding.itemId);
    row.classList.toggle("selected", box.checked);
    onToggle();
  });
  row.appendChild(box);

  const body = doc.createElement("div");
  body.className = "doifix-body";

  const title = doc.createElement("div");
  title.className = "doifix-title";
  title.textContent = finding.title;
  title.appendChild(badge(doc, finding.verdict));
  title.appendChild(badge(doc, finding.certain ? "certain" : "uncertain", finding.certain ? "certain" : "malformed"));
  body.appendChild(title);
  if (finding.note) {
    const note = doc.createElement("div");
    note.className = "doifix-line";
    note.textContent = "Uncertain: " + finding.note;
    body.appendChild(note);
  }

  const doiLine = doc.createElement("div");
  doiLine.className = "doifix-line";
  doiLine.appendChild(doc.createTextNode("DOI: "));
  const oldSpan = doc.createElement("span");
  oldSpan.className = "doifix-old";
  oldSpan.textContent = plan.oldDoi;
  doiLine.appendChild(oldSpan);
  doiLine.appendChild(doc.createTextNode(" → "));
  const newSpan = doc.createElement("span");
  if (plan.newDoi) {
    newSpan.className = "doifix-new";
    newSpan.textContent = plan.newDoi;
  } else {
    newSpan.className = "doifix-removed";
    newSpan.textContent = "(cleared, tagged for review)";
  }
  doiLine.appendChild(newSpan);
  body.appendChild(doiLine);

  const extraLine = doc.createElement("div");
  extraLine.className = "doifix-line";
  extraLine.textContent = `Extra: adds "${plan.extraLine}"` + (plan.tags.length ? ` · Tag: adds "${plan.tags.join('", "')}"` : "");
  body.appendChild(extraLine);

  if (finding.resolvedTitle) {
    const wrongLine = doc.createElement("div");
    wrongLine.className = "doifix-line";
    wrongLine.textContent = `Old DOI actually points to: "${finding.resolvedTitle}"`;
    body.appendChild(wrongLine);
  }

  const recoverLine = doc.createElement("div");
  recoverLine.className = "doifix-line";
  recoverLine.textContent = plan.recoverFrom
    ? "→ will be saved as a new reference in this item's collections"
    : "→ no new reference (the old DOI was malformed and never resolved)";
  body.appendChild(recoverLine);

  row.appendChild(body);
  return row;
}

function renderDeadRows(doc: Document, list: Element, dead: DoiFinding[]) {
  for (const finding of dead) {
    const row = doc.createElement("div");
    row.className = "doifix-row readonly";

    const body = doc.createElement("div");
    body.className = "doifix-body";

    const title = doc.createElement("div");
    title.className = "doifix-title";
    title.textContent = finding.title;
    title.appendChild(badge(doc, finding.verdict, finding.verdict === "unchecked" ? "dead" : finding.verdict));
    body.appendChild(title);

    const line = doc.createElement("div");
    line.className = "doifix-line";
    line.textContent = `DOI ${finding.oldDoi} ${finding.note ?? "could not be resolved — left untouched."}`;
    body.appendChild(line);

    row.appendChild(body);
    list.appendChild(row);
  }
}

function badge(doc: Document, verdict: string, look = verdict): HTMLElement {
  const el = doc.createElement("span");
  el.className = `doifix-badge doifix-badge-${look}`;
  el.textContent = verdict;
  return el;
}

function renderOutcomes(
  doc: Document,
  list: Element,
  status: Element,
  summary: Element,
  outcomes: ApplyOutcome[],
) {
  while (list.firstChild) list.removeChild(list.firstChild);

  const corrected = outcomes.filter(o => o.repaired === "doi-corrected" && !o.skipped).length;
  const cleared = outcomes.filter(o => o.repaired === "doi-cleared" && !o.skipped).length;
  const created = outcomes.filter(o => o.createdTitle && !o.alreadyPresent).length;
  const present = outcomes.filter(o => o.alreadyPresent).length;
  const skipped = outcomes.filter(o => o.skipped).length;
  const failed = outcomes.filter(o => o.error).length;

  status.textContent = "Done.";
  summary.textContent =
    `${corrected} DOI(s) corrected · ${cleared} cleared · ${created} new reference(s) · ` +
    `${present} already in library` + (skipped > 0 ? ` · ${skipped} not changed` : "") +
    (failed > 0 ? ` · ${failed} recovery failed` : "");

  for (const outcome of outcomes) {
    const row = doc.createElement("div");
    row.className = "doifix-row readonly";

    const body = doc.createElement("div");
    body.className = "doifix-body";

    const title = doc.createElement("div");
    title.className = "doifix-title";
    title.textContent = outcome.title;
    body.appendChild(title);

    const line = doc.createElement("div");
    line.className = "doifix-line";
    if (outcome.skipped) line.classList.add("doifix-removed");
    line.textContent = outcome.skipped ? `Not changed. ${outcome.skipped}` : outcome.repaired === "doi-corrected"
      ? `DOI set to ${outcome.newDoi}`
      : "DOI cleared and tagged for review";
    body.appendChild(line);

    if (outcome.createdTitle) {
      const created = doc.createElement("div");
      created.className = "doifix-line";
      created.textContent = outcome.alreadyPresent
        ? `Recovered article already in library: "${outcome.createdTitle}"`
        : `New reference created: "${outcome.createdTitle}"`;
      body.appendChild(created);
    }

    if (outcome.error) {
      const err = doc.createElement("div");
      err.className = "doifix-line doifix-removed";
      err.textContent = `Recovery failed: ${outcome.error}`;
      body.appendChild(err);
    }

    row.appendChild(body);
    list.appendChild(row);
  }
}

/** Entry point for the Tools menu. */
export function runDoiFixerWithUI(): void {
  const mainWin = Zotero.getMainWindow() as MainWindowWithOpenDialog | null;
  if (!mainWin) return;
  const access = new SourceAccess();
  const alone = !["PubMed", "EuropePMC", "OpenLibrary", "DOAJ"].some(s => access.allows(s));
  const why = "check every DOI" + (alone ? "; no other service is contacted" : "");
  if (!consentOrSay(access, "Fix DOIs", [{ sources: ["CrossRef"], why }])) return;
  openDoiFixerDialog(mainWin, access);
}
