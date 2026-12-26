/**
 * Keys for the row of source tabs: Tab reaches the row once, the arrows, Home
 * and End move along it, Enter or Space shows the results of the focused source.
 */
export function setupTabKeys(row: Element | null): void {
  row?.addEventListener("keydown", (event) => {
    const e = event as KeyboardEvent;
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return; // Ctrl+Enter belongs to the window
    const tabs = [...row.querySelectorAll<HTMLElement>('[role="tab"]')];
    const at = tabs.findIndex(tab => tab === e.target);
    if (at < 0) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      tabs[at].click();
      return;
    }
    const to = nextTab(e.key, at, tabs.length);
    if (to < 0) return;
    e.preventDefault();
    tabs.forEach((tab, i) => tab.setAttribute("tabindex", i === to ? "0" : "-1"));
    tabs[to].focus();
  });
}

/** Where a key leads from tab `at` of `count`, or -1 when it does not move. */
export function nextTab(key: string, at: number, count: number): number {
  switch (key) {
    case "ArrowRight": return (at + 1) % count;
    case "ArrowLeft": return (at + count - 1) % count;
    case "Home": return 0;
    case "End": return count - 1;
    default: return -1;
  }
}
