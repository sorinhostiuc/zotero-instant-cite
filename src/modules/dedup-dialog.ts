/**
 * Merge dialog — minimal modal overlay for choosing master + confirming merge.
 *
 * Manual override mode: no automatic blocking on author/DOI mismatch.
 * Shows non-blocking warning lines for things worth checking, but the user
 * always has final say.
 */

import { readValue, showValue } from "./change-journal";
import { mergeItems, reconcileFields, scoreItemForMaster } from "./dedup-manager";
import { difference } from "./single-update";
import { noticeKind, titleConflict } from "./utils/doi";

interface MergeOptions {
  /** Items selected by user. Those without an id are online records, not saved yet. */
  items: Zotero.Item[];
  /** Called before anything is written; throws when the items no longer stand for the selection */
  check?: () => void;
  /** Called after a successful merge with the master item */
  onMerged?: (master: Zotero.Item) => void;
}

export function openMergeDialog(doc: Document, opts: MergeOptions) {
  if (opts.items.length < 2) return;

  const overlay = doc.createElement("div");
  overlay.className = "edit-overlay";

  const modal = doc.createElement("div");
  modal.className = "edit-modal";
  modal.style.cssText = "max-width:680px;";

  // --- Header ---
  const header = doc.createElement("div");
  header.className = "edit-modal-header";
  header.textContent = "Merge " + opts.items.length + " references";
  modal.appendChild(header);

  const form = doc.createElement("div");
  form.className = "edit-modal-form";

  // --- Intro line ---
  const intro = doc.createElement("div");
  intro.className = "settings-description";
  intro.textContent =
    "Choose the reference to keep. It keeps its item type, and its empty fields are filled from the others. "
    + "The other library items are moved to Trash. An online result enters the library only if you keep it.";
  form.appendChild(intro);

  // --- Non-blocking warnings ---
  const warnings = collectWarnings(opts.items);
  if (warnings.length > 0) {
    const warnBox = doc.createElement("div");
    warnBox.style.cssText =
      "margin-top:10px;padding:8px 12px;background:#fff3e0;border-left:3px solid #ff9800;" +
      "font-size:13px;color:#5d4037;";
    for (const w of warnings) {
      const line = doc.createElement("div");
      line.textContent = "⚠ " + w;
      warnBox.appendChild(line);
    }
    form.appendChild(warnBox);
  }

  // --- Master picker ---
  const pickerHeader = doc.createElement("div");
  pickerHeader.className = "settings-section-title";
  pickerHeader.style.cssText = "margin-top:14px;";
  pickerHeader.textContent = "Keep";
  form.appendChild(pickerHeader);

  // Score each item, sort highest first, suggest top
  const scored = opts.items.map(it => ({ item: it, score: scoreItemForMaster(it) }));
  // An item of the library may already be cited in documents, so it goes before an online result
  scored.sort((a, b) => Number(!!b.item.id) - Number(!!a.item.id) || b.score - a.score);
  let chosen: Zotero.Item = scored[0].item;

  for (const { item, score } of scored) {
    const row = doc.createElement("label");
    row.style.cssText =
      "display:flex;gap:10px;align-items:flex-start;padding:8px;margin-top:4px;" +
      "border:1px solid #ddd;border-radius:4px;cursor:pointer;";

    const radio = doc.createElement("input") as HTMLInputElement;
    radio.type = "radio";
    radio.name = "merge-master";
    radio.value = String(opts.items.indexOf(item));
    radio.checked = item === chosen;
    radio.style.marginTop = "4px";
    radio.addEventListener("change", () => {
      if (!radio.checked) return;
      chosen = item;
      showFills();
    });
    row.appendChild(radio);

    const info = doc.createElement("div");
    info.style.cssText = "flex:1;min-width:0;";

    const titleEl = doc.createElement("div");
    titleEl.style.cssText = "font-weight:600;color:#1a73e8;";
    titleEl.textContent = (item.getField("title") as string) || "(no title)";
    info.appendChild(titleEl);

    const meta = doc.createElement("div");
    meta.style.cssText = "font-size:12px;color:#555;margin-top:2px;";
    meta.textContent = describeItem(item, score);
    info.appendChild(meta);

    row.appendChild(info);
    form.appendChild(row);
  }

  // --- What the merge writes on the chosen master ---
  const fills = doc.createElement("div");
  fills.id = "merge-fills";
  fills.style.cssText = "margin-top:10px;font-size:13px;color:#333;white-space:pre-wrap;";
  const showFills = () => {
    const lines = filledFields(chosen, opts.items.filter(it => it !== chosen));
    fills.textContent = "Item type after the merge: " + typeLabel(chosen) + "\n"
      + (lines.length ? "Will be filled in:\n" + lines.join("\n") : "No other field changes.");
  };
  showFills();
  form.appendChild(fills);

  // --- Refresh-Word reminder ---
  const reminder = doc.createElement("div");
  reminder.style.cssText =
    "margin-top:14px;padding:8px 12px;background:#e3f2fd;border-left:3px solid #2196f3;" +
    "font-size:13px;color:#0d47a1;";
  const reminderStrong = doc.createElement("strong");
  reminderStrong.textContent = "After merge: ";
  reminder.appendChild(reminderStrong);
  reminder.appendChild(doc.createTextNode(
    "open any Word document using these references and click "
  ));
  const refreshEm = doc.createElement("em");
  refreshEm.textContent = "Add-ins → Zotero → Refresh";
  reminder.appendChild(refreshEm);
  reminder.appendChild(doc.createTextNode(" "));
  const beforeStrong = doc.createElement("strong");
  beforeStrong.textContent = "before emptying Trash";
  reminder.appendChild(beforeStrong);
  reminder.appendChild(doc.createTextNode(
    ". Citations auto-redirect to the reference you keep."
  ));
  form.appendChild(reminder);

  modal.appendChild(form);

  // --- Footer ---
  const footer = doc.createElement("div");
  footer.className = "edit-modal-footer";

  const cancelBtn = doc.createElement("button");
  cancelBtn.className = "footer-btn";
  cancelBtn.textContent = "Cancel";
  footer.appendChild(cancelBtn);

  const mergeBtn = doc.createElement("button");
  mergeBtn.className = "footer-btn primary";
  mergeBtn.textContent = "Merge";
  footer.appendChild(mergeBtn);

  modal.appendChild(footer);
  overlay.appendChild(modal);
  doc.body.appendChild(overlay);

  const close = () => overlay.remove();

  cancelBtn.addEventListener("click", (e) => { e.stopPropagation(); close(); });
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  overlay.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
  });

  mergeBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    mergeBtn.disabled = true;
    cancelBtn.disabled = true;
    form.querySelectorAll("input").forEach(el => { (el as HTMLInputElement).disabled = true; });
    mergeBtn.textContent = "Merging…";
    try {
      const master = chosen;
      opts.check?.();
      await mergeItems(master, opts.items.filter(it => it !== master));
      close();
      if (opts.onMerged) opts.onMerged(master);
    } catch (err) {
      Zotero.log("[InstantCite] Merge failed: " + err);
      mergeBtn.textContent = "Merge failed";
      mergeBtn.style.color = "#d32f2f";
      intro.style.color = "#d32f2f";
      intro.textContent = "Merge failed, the items were left as they were. " + ((err as any)?.message ?? err);
      cancelBtn.disabled = false;
    }
  });
}

/** The master's fields that the merge would fill, one line each. Worked out on a copy. */
export function filledFields(master: Zotero.Item, secondaries: Zotero.Item[]): string[] {
  const draft = (master as any).clone() as Zotero.Item;
  reconcileFields(draft, secondaries);
  return difference(master, draft, "").map(c => {
    // Extra keeps its own text; only the added lines are news.
    const own = String(readValue(master, "extra"));
    const text = showValue(c.new);
    return `${c.field}: ${c.field === "extra" && own ? text.slice(own.length).trim() : text}`;
  });
}

/** Collect non-blocking warnings — things worth flagging but never blocking. */
export function collectWarnings(items: Zotero.Item[]): string[] {
  const warnings: string[] = [];
  const read = (it: Zotero.Item, field: string) => {
    try { return String(it.getField(field as any) || "").trim(); } catch { return ""; /* not on this type */ }
  };

  if (new Set(items.map(it => it.libraryID)).size > 1) {
    warnings.push("Items are in different libraries. Zotero cannot merge them.");
  }

  // One work and something published about it, or another version of it
  const titles = items.map(it => read(it, "title"));
  const notices = new Set(titles.map(noticeKind));
  if (notices.size > 1) {
    warnings.push("Not all items are the same kind of publication: " + Array.from(notices).filter(Boolean).join(", ")
      + ". A correction or retraction notice is a separate work.");
  } else if (titles.some((t, i) => titles.slice(i + 1).some(u => titleConflict(t, u)))) {
    warnings.push("The titles point to different editions, parts or works.");
  }
  const preprints = items.filter(it => Zotero.ItemTypes.getName(it.itemTypeID) === "preprint"
    || /^10\.(1101|48550|2139|21203|20944|26434)\//.test(read(it, "DOI"))).length;
  if (preprints > 0 && preprints < items.length) {
    warnings.push("A preprint and a published version are selected. They can differ in content.");
  }
  const editions = new Set(items.map(it => read(it, "edition").toLowerCase()).filter(Boolean));
  if (editions.size > 1) {
    warnings.push("Items are different editions: " + Array.from(editions).join(", ") + ".");
  }

  // Different DOIs
  const dois = new Set<string>();
  for (const it of items) {
    try {
      const d = String(it.getField("DOI") || "").trim().toLowerCase();
      if (d) dois.add(d);
    } catch { /* */ }
  }
  if (dois.size > 1) {
    warnings.push("Items have " + dois.size + " different DOIs — confirm they're the same publication.");
  }

  // Different ISBNs
  const isbns = new Set<string>();
  for (const it of items) {
    try {
      const s = String(it.getField("ISBN") || "").replace(/[^0-9X]/gi, "");
      if (s) isbns.add(s);
    } catch { /* */ }
  }
  if (isbns.size > 1) {
    warnings.push("Items have " + isbns.size + " different ISBNs.");
  }

  // Different item types
  const types = new Set<string>();
  for (const it of items) {
    try {
      const t = typeLabel(it);
      if (t) types.add(t);
    } catch { /* */ }
  }
  if (types.size > 1) {
    warnings.push("Items are of different types: " + Array.from(types).join(", ") + ". The merged reference has the type of the one you keep.");
  }

  return warnings;
}

/** The item type as Zotero names it */
function typeLabel(item: Zotero.Item): string {
  const types = Zotero.ItemTypes as any;
  try { return types.getLocalizedString(item.itemTypeID) || types.getName(item.itemTypeID); } catch { return types.getName(item.itemTypeID); }
}

/** Compact one-line description for a candidate row. */
function describeItem(item: Zotero.Item, score: number): string {
  const parts: string[] = [typeLabel(item)];
  if (!item.id) parts.push("online, not in your library");

  // First creator
  const creators = item.getCreators();
  if (creators.length > 0) {
    const c = creators[0];
    const surname = (c.lastName || c.firstName || "").trim();
    if (surname) parts.push(surname + (creators.length > 1 ? " et al." : ""));
  }

  // Year
  const date = String(item.getField("date") || "");
  const yearMatch = date.match(/\d{4}/);
  if (yearMatch) parts.push(yearMatch[0]);

  // PDF/attachment count
  let pdfCount = 0;
  let otherCount = 0;
  for (const attId of item.getAttachments()) {
    const att = Zotero.Items.get(attId);
    if (!att) continue;
    if (att.attachmentContentType === "application/pdf") pdfCount++;
    else otherCount++;
  }
  if (pdfCount > 0) parts.push(pdfCount + " PDF" + (pdfCount > 1 ? "s" : ""));
  if (otherCount > 0) parts.push(otherCount + " link" + (otherCount > 1 ? "s" : ""));

  // Collections
  const collCount = item.getCollections().length;
  if (collCount > 0) parts.push(collCount + " collection" + (collCount > 1 ? "s" : ""));

  // Score (helpful to see why a candidate was auto-suggested)
  parts.push("score " + score);

  return parts.join(" · ");
}
