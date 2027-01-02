import type { PaperResult } from "./api/types";
import { canFetchAbstract, fetchAbstract, noAbstractMessage } from "./api/abstract-fetch";
import { askFrom, SourceAccess } from "./source-consent";

type SelectCallback = (paper: PaperResult, selected: boolean) => void;
type ActionCallback = (paper: PaperResult, action: "addLibrary" | "addCite" | "downloadPdf" | "edit" | "autoUpdate" | "openBrowser", card?: HTMLElement) => unknown;

export function renderResults(
  doc: Document,
  papers: PaperResult[],
  onSelect: SelectCallback,
  onAction: ActionCallback,
  selectedIds: Set<string>,
  /** Citations of the work in this document, or only whether there is one */
  isCited: (paper: PaperResult) => boolean | number = () => false,
) {
  const container = doc.getElementById("results-container");
  if (!container) return;
  const kept = keepCardState(container);
  container.textContent = "";

  if (papers.length === 0) {
    const empty = doc.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "No results found";
    container.appendChild(empty);
    return;
  }

  for (const paper of papers) {
    container.appendChild(createResultCard(doc, paper, onSelect, onAction, selectedIds.has(paper.id), isCited(paper), kept.take(paper.id)));
  }
  kept.restoreFocus();
}

const cardOf = (container: HTMLElement, id: string) =>
  Array.from(container.children).find(c => (c as HTMLElement).dataset.paperId === id) as HTMLElement | undefined;

/** The record a kept control stands for now: every answer of a source may bring a new, merged one. */
const currentPaper = new WeakMap<HTMLElement, PaperResult>();

type KeptControls = { panel?: HTMLElement; add?: HTMLElement };

/** What a redraw would lose: abstracts, also one still loading, the outcome of Add to Library, and the focus. */
function keepCardState(container: HTMLElement) {
  const controls = new Map<string, KeptControls>();
  for (const card of Array.from(container.children) as HTMLElement[]) {
    const id = card.dataset.paperId;
    if (!id || controls.has(id)) continue;
    controls.set(id, {
      panel: (card.querySelector(".result-abstract") as HTMLElement | null) ?? undefined,
      add: (card.querySelector(".action-btn[data-used]") as HTMLElement | null) ?? undefined,
    });
  }
  const focused = container.ownerDocument.activeElement as HTMLElement | null;
  const id = focused && container.contains(focused)
    ? (focused.closest(".result-card") as HTMLElement | null)?.dataset.paperId : undefined;
  const label = focused?.classList.contains("action-btn") ? focused.textContent : null;
  return {
    /** Once only: two cards with the same id must not share a control */
    take(paperId: string) {
      const kept = controls.get(paperId);
      controls.delete(paperId);
      return kept;
    },
    restoreFocus() {
      const card = id === undefined ? undefined : cardOf(container, id);
      const control = card && ((label !== null && Array.from(card.querySelectorAll(".action-btn")).find(b => b.textContent === label))
        || card.querySelector(".result-checkbox"));
      (control as HTMLElement | undefined)?.focus({ preventScroll: true });
    },
  };
}

/** Types worth telling apart from a journal article */
const TYPE_BADGES: Record<string, string> = {
  book: "Book", bookSection: "Chapter", report: "Report", thesis: "Thesis", preprint: "Preprint",
  dataset: "Dataset", computerProgram: "Software", conferencePaper: "Conference paper", webpage: "Web page",
};

function createResultCard(
  doc: Document,
  paper: PaperResult,
  onSelect: SelectCallback,
  onAction: ActionCallback,
  isSelected: boolean,
  cited: boolean | number = false,
  kept: KeptControls = {},
): HTMLElement {
  const card = doc.createElement("div");
  card.dataset.paperId = paper.id;
  card.className = "result-card" + (isSelected ? " selected" : "");

  // Checkbox
  const checkbox = doc.createElement("input") as HTMLInputElement;
  checkbox.type = "checkbox";
  checkbox.className = "result-checkbox";
  checkbox.checked = isSelected;
  checkbox.addEventListener("click", (e) => {
    e.stopPropagation();
    card.classList.toggle("selected", checkbox.checked);
    onSelect(paper, checkbox.checked);
  });
  card.appendChild(checkbox);

  const content = doc.createElement("div");
  content.className = "result-content";

  // Title
  const title = doc.createElement("div");
  title.className = "result-title";
  title.textContent = paper.shownTitle ?? paper.title;
  content.appendChild(title);

  // Authors
  const authors = doc.createElement("div");
  authors.className = "result-authors";
  const authorStr = paper.authors.slice(0, 3).map((a) => a.creatorType === "editor" ? `${a.name} (ed.)` : a.name).join(", ");
  authors.textContent = paper.authors.length > 3 ? `${authorStr} et al.` : authorStr;
  content.appendChild(authors);

  // Meta: Year \u2022 Journal Volume(Issue): Pages
  const meta = doc.createElement("div");
  meta.className = "result-meta";
  const parts: string[] = [];
  const page = ["webpage", "blogPost"].includes(paper.zoteroJSON?.itemType) ? paper.zoteroJSON : undefined;
  if (page) parts.push(page.date || "No date on the page");
  else if (paper.year) parts.push(String(paper.year));
  const venue = paper.journal || paper.publisher;
  if (venue) parts.push(venue);
  // Volume + issue as "Vol. X(Issue Y)" or just "Vol. X" / "Issue Y"
  const volIssue: string[] = [];
  if (paper.volume) volIssue.push(paper.volume);
  if (paper.issue) volIssue.push(`(${paper.issue})`);
  if (volIssue.length > 0) parts.push(volIssue.join(" "));
  if (paper.pages) parts.push(paper.pages);
  if (page) {
    if (!paper.authors.length) parts.unshift("No author on the page");
    parts.push("Accessed today");
  }
  meta.textContent = parts.join(" \u2022 ");
  content.appendChild(meta);

  checkbox.setAttribute("aria-label", "Select: " + (paper.shownTitle ?? paper.title));

  // Badges
  const badges = doc.createElement("div");
  badges.className = "result-badges";
  if (cited) {
    const times = Number(cited) > 1 ? ` \u00b7 ${cited}\u00d7` : "";
    badges.appendChild(makeBadge(doc, "Cited in this document" + times, "badge-doc"));
  }
  const type = TYPE_BADGES[paper.itemType ?? ""] ?? (paper.isbn && !paper.itemType ? "Book" : undefined);
  if (type) badges.appendChild(makeBadge(doc, type, "badge-book"));
  if (paper.citationCount && paper.citationCount > 0) {
    badges.appendChild(makeBadge(doc, `Cited ${paper.citationCount}x`, "badge-citations"));
  }
  if (paper.isOpenAccess) {
    badges.appendChild(makeBadge(doc, "Open Access", "badge-oa"));
  }
  if (paper.pdfUrl) {
    badges.appendChild(makeBadge(doc, "PDF", "badge-pdf"));
  }
  if (paper.itemType === "case") {
    badges.appendChild(makeBadge(doc, "Case Law", "badge-case"));
  }
  if (paper.itemType === "statute") {
    badges.appendChild(makeBadge(doc, "Legislation", "badge-legislation"));
  }
  content.appendChild(badges);

  // Identifiers
  const idParts: string[] = [];
  if (paper.pmid) idParts.push("PMID: " + paper.pmid);
  if (paper.doi) idParts.push("DOI: " + paper.doi);
  if (paper.isbn) idParts.push("ISBN: " + paper.isbn);
  if (paper.ecli) idParts.push("ECLI: " + paper.ecli);
  if (paper.celex) idParts.push("CELEX: " + paper.celex);
  if (paper.caseNumber) idParts.push("App. No. " + paper.caseNumber);
  if (idParts.length > 0) {
    const ids = doc.createElement("div");
    ids.className = "result-identifiers";
    ids.textContent = idParts.join(" \u2022 ");
    content.appendChild(ids);
  }

  // Sources
  const sources = doc.createElement("div");
  sources.className = "result-sources";
  sources.textContent = "Found in: " + paper.sources.join(", ");
  content.appendChild(sources);

  // Action buttons
  const actions = doc.createElement("div");
  actions.className = "result-actions";

  const addBtn = kept.add ?? makeBtn(doc, "Add to Library", (e) => {
    e.stopPropagation();
    const btn = e.target as HTMLElement;
    void showAdded(btn, () => onAction(currentPaper.get(btn) ?? paper, "addLibrary", btn.closest(".result-card") as HTMLElement));
  });
  currentPaper.set(addBtn, paper);
  actions.appendChild(addBtn);

  actions.appendChild(makeBtn(doc, "Edit", (e) => {
    e.stopPropagation();
    onAction(paper, "edit", card);
  }));

  actions.appendChild(makeBtn(doc, "AutoUpdate", (e) => {
    e.stopPropagation();
    onAction(paper, "autoUpdate", card);
  }));

  // Show download button: explicit PDF URL, or OA, or has DOI (Zotero can try Unpaywall)
  if (paper.pdfUrl || paper.isOpenAccess || paper.doi) {
    const label = paper.pdfUrl ? "Download PDF" : (paper.isOpenAccess ? "Find PDF (OA)" : "Find PDF");
    actions.appendChild(makeBtn(doc, label, (e) => {
      e.stopPropagation();
      const btn = e.target as HTMLElement;
      btn.textContent = "Downloading...";
      btn.style.pointerEvents = "none";
      onAction(paper, "downloadPdf", card);
    }));
  }

  // Open button — opens PDF locally if downloaded, otherwise opens in browser
  if (paper.doi || paper.pdfUrl || paper.url) {
    actions.appendChild(makeBtn(doc, "Open in Browser", (e) => {
      e.stopPropagation();
      onAction(paper, "openBrowser", card);
    }));
  }

  // Abstract on demand: nothing is fetched until the button is clicked
  if (canFetchAbstract(paper)) {
    const panel = kept.panel ?? doc.createElement("div");
    currentPaper.set(panel, paper);
    // The abstract on screen is the one saved with the paper
    if (kept.panel && panel.textContent && paper.abstract) showAbstract(panel, paper.abstract);
    else if (panel.dataset.loaded) paper.abstract = panel.textContent ?? undefined;
    if (!kept.panel) {
      panel.className = "result-abstract";
      panel.hidden = true;
      // Selecting text in the abstract must not toggle the card
      panel.addEventListener("click", (e) => e.stopPropagation());
    }
    actions.appendChild(makeBtn(doc, panel.hidden ? "Abstract" : "Hide abstract", (e) => {
      e.stopPropagation();
      toggleAbstract(paper, panel, e.target as HTMLElement);
    }));
    content.appendChild(actions);
    content.appendChild(panel);
  } else {
    content.appendChild(actions);
  }

  // Click card = toggle select
  card.addEventListener("click", (e) => {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === "BUTTON" || tag === "INPUT") return;
    checkbox.checked = !checkbox.checked;
    card.classList.toggle("selected", checkbox.checked);
    onSelect(paper, checkbox.checked);
  });

  card.appendChild(content);
  return card;
}

/** "Added!" only once the paper is saved; a failure can be tried again. */
async function showAdded(btn: HTMLElement, add: () => unknown) {
  if (btn.dataset.busy) return;
  btn.dataset.busy = btn.dataset.used = "1";
  const added = await Promise.resolve().then(add).catch(() => false);
  delete btn.dataset.busy;
  btn.textContent = added === false ? "1 paper not added. Retry" : "Added!";
  btn.style.color = added === false ? "#d32f2f" : "#388e3c";
}

function showAbstract(panel: HTMLElement, text: string) {
  panel.dataset.loaded = "1";
  panel.classList.remove("abstract-pending");
  panel.textContent = text;
}

async function toggleAbstract(paper: PaperResult, panel: HTMLElement, btn: HTMLElement) {
  if (!panel.hidden) {
    panel.hidden = true;
    btn.textContent = "Abstract";
    return;
  }
  panel.hidden = false;
  btn.textContent = "Hide abstract";
  if (panel.dataset.loaded) return;
  panel.classList.add("abstract-pending");
  panel.textContent = "Loading abstract...";
  const access = new SourceAccess(undefined,
    askFrom(panel.ownerDocument.defaultView, () => !panel.isConnected));
  const text = await fetchAbstract(paper, access).catch(() => undefined);
  const now = currentPaper.get(panel) ?? paper;
  if (now.abstract || text) {
    showAbstract(panel, now.abstract ||= text!);
  } else {
    panel.classList.add("abstract-pending");
    panel.textContent = noAbstractMessage(paper, access);
  }
}

function makeBadge(doc: Document, text: string, cls: string): HTMLElement {
  const el = doc.createElement("span");
  el.className = "result-badge " + cls;
  el.textContent = text;
  return el;
}

function makeBtn(doc: Document, label: string, onClick: (e: Event) => void, primary = false): HTMLElement {
  const btn = doc.createElement("button");
  btn.className = primary ? "action-btn primary" : "action-btn";
  btn.textContent = label;
  btn.addEventListener("click", onClick);
  return btn;
}

export function clearResults(doc: Document) {
  const c = doc.getElementById("results-container");
  if (c) c.textContent = "";
}

export function showLoading(doc: Document) {
  const c = doc.getElementById("results-container");
  if (!c) return;
  c.textContent = "";
  const wrap = doc.createElement("div");
  wrap.className = "loading";
  const spinner = doc.createElement("div");
  spinner.className = "loading-spinner";
  const text = doc.createElement("div");
  text.textContent = "Searching all sources...";
  wrap.appendChild(spinner);
  wrap.appendChild(text);
  c.appendChild(wrap);
}

/** The search is over or was given up: results already on screen stay. */
export function hideLoading(doc: Document) {
  doc.querySelector("#results-container > .loading")?.remove();
}

export function updateSourceTabs(
  doc: Document,
  counts: Record<string, number>,
  total: number,
  /** Sources that have not answered yet, and those not asked for lack of a token */
  pending: string[] = [],
  unconfigured: string[] = [],
) {
  const allBadge = doc.querySelector('.tab[data-source="all"] .badge');
  if (allBadge) allBadge.textContent = String(total);

  // A source without hits is absent from counts: clear what the last search left.
  doc.querySelectorAll('.tab:not([data-source="all"])').forEach((tab) => {
    const source = (tab as HTMLElement).dataset?.source ?? "";
    const badge = tab.querySelector(".badge");
    if (!badge) return;
    const waiting = pending.includes(source), off = unconfigured.includes(source);
    badge.textContent = waiting ? "\u2026" : off ? "\u2013" : String(counts[source] ?? 0);
    const title = waiting ? "Still searching" : off ? "Not searched: it needs a free API token (settings)" : "";
    if (title) tab.setAttribute("title", title);
    else tab.removeAttribute("title");
  });
}
