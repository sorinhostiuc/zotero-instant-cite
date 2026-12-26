import { beforeEach, describe, expect, it, vi } from "vitest";

const tools = vi.hoisted(() => ({
  search: vi.fn(), creators: vi.fn(), dois: vi.fn(), update: vi.fn(), authors: vi.fn(), journal: vi.fn(),
}));
vi.mock("../src/modules/search-dialog", () => ({ openSearchDialog: tools.search, closeDialogForShutdown: vi.fn() }));
vi.mock("../src/modules/integration-patch", () => ({ patchCitationDialog: vi.fn(), unpatchCitationDialog: vi.fn() }));
vi.mock("../src/modules/creator-fixer", () => ({ runFixerWithUI: tools.creators, runAuthorRestoreWithUI: tools.authors }));
vi.mock("../src/modules/doi-fixer-dialog", () => ({ runDoiFixerWithUI: tools.dois }));
vi.mock("../src/modules/auto-updater", () => ({ runBatchAutoUpdateWithUI: tools.update }));
vi.mock("../src/modules/item-updater", () => ({ updateSelectedItems: vi.fn() }));
vi.mock("../src/modules/review-dialog", () => ({ runRestoreWithUI: tools.journal }));

function fakeWindow() {
  const byId = new Map<string, any>();
  const make = (id = ""): any => ({
    id, handlers: {} as Record<string, () => void>,
    setAttribute() {}, removeEventListener() {},
    addEventListener(type: string, handler: () => void) { this.handlers[type] = handler; },
    appendChild(child: any) { byId.set(child.id, child); },
    remove() { byId.delete(this.id); },
  });
  for (const id of ["menu_ToolsPopup", "mainKeyset"]) byId.set(id, make(id));
  return {
    byId, addEventListener() {}, removeEventListener() {},
    document: { getElementById: (id: string) => byId.get(id) ?? null, createElementNS: () => make() },
  } as any;
}

describe("the Tools menu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).Zotero = { log: () => {}, getMainWindows: () => [] };
  });

  it("starts the tool that each entry names, and leaves nothing behind", async () => {
    const { onMainWindowLoad, onMainWindowUnload } = await import("../src/hooks");
    const window = fakeWindow();
    onMainWindowLoad({ window });
    const entries: Array<[string, ReturnType<typeof vi.fn>]> = [
      ["menu-search", tools.search], ["menu-fix-creators", tools.creators], ["menu-fix-dois", tools.dois],
      ["menu-autoupdate", tools.update], ["menu-restore-authors", tools.authors], ["menu-restore-journal", tools.journal],
    ];
    for (const [id, tool] of entries) {
      expect(tool).not.toHaveBeenCalled();
      window.byId.get("instantcite-" + id).handlers.command();
      expect(tool).toHaveBeenCalledTimes(1);
    }
    onMainWindowUnload({ window });
    expect([...window.byId.keys()]).toEqual(["menu_ToolsPopup", "mainKeyset"]);
  });

  it("listens to the menu that Zotero opens on a right click", async () => {
    const { onMainWindowLoad, onMainWindowUnload } = await import("../src/hooks");
    const window = fakeWindow();
    const itemMenu = { id: "zotero-itemmenu", addEventListener: vi.fn(), removeEventListener: vi.fn() };
    window.byId.set(itemMenu.id, itemMenu);
    onMainWindowLoad({ window });
    expect(itemMenu.addEventListener.mock.calls[0][0]).toBe("popupshowing");
    onMainWindowUnload({ window });
    expect(itemMenu.removeEventListener.mock.calls[0][0]).toBe("popupshowing");
  });
});
