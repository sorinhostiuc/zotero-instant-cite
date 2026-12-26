import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/modules/search-dialog", () => ({
  openSearchDialogForCitation: vi.fn(),
  prepareSearchDialogForPendingCitation: vi.fn(),
}));

vi.mock("../src/modules/dialog-window-manager", () => ({ dialogWindowLoading: vi.fn(() => null) }));

vi.mock("../src/modules/preferences", () => ({
  isInterceptCitations: vi.fn(() => true),
}));

import { dialogWindowLoading } from "../src/modules/dialog-window-manager";
import { openSearchDialogForCitation, prepareSearchDialogForPendingCitation } from "../src/modules/search-dialog";
import {
  addDocumentItemIds,
  getDocumentItemIds,
  loadDocumentItemIdsFromCitationIO,
  patchCitationDialog,
  resetDocumentItemIds,
  unpatchCitationDialog,
} from "../src/modules/integration-patch";

describe("integration patch document citation loading", () => {
  it("can return seeded citation IDs without awaiting the full document scan", async () => {
    resetDocumentItemIds(new Set([7, 8]));

    let fullScanResolved = false;
    const fullScanPromise = new Promise(resolve => {
      setTimeout(() => {
        fullScanResolved = true;
        resolve({ "99": [] });
      }, 25);
    });

    const ids = await (loadDocumentItemIdsFromCitationIO as any)(
      { _citationsByItemIDPromise: fullScanPromise },
      { waitForFullScan: false },
    );

    expect([...ids]).toEqual([7, 8]);
    expect(fullScanResolved).toBe(false);
  });

  it("still loads full document citation IDs when explicitly requested", async () => {
    resetDocumentItemIds(new Set([7, 8]));

    const ids = await loadDocumentItemIdsFromCitationIO({
      _citationsByItemIDPromise: Promise.resolve({ "99": [], "100": [] }),
    });

    expect([...ids]).toEqual([99, 100]);
  });

  it("reads a synchronous citation map when no promise is exposed", async () => {
    resetDocumentItemIds(new Set());

    const ids = await loadDocumentItemIdsFromCitationIO(
      { citationsByItemID: { "12": [{}], "15": [{}] } },
      { waitForFullScan: true },
    );

    expect([...ids].sort((a, b) => a - b)).toEqual([12, 15]);
  });

  it("does not clobber a good synchronous scan with an empty async result", async () => {
    resetDocumentItemIds(new Set());

    const ids = await loadDocumentItemIdsFromCitationIO({
      citationsByItemID: { "3": [{}], "4": [{}] },
      _citationsByItemIDPromise: Promise.resolve({}),
    });

    expect([...ids].sort((a, b) => a - b)).toEqual([3, 4]);
  });

  it("merges item IDs without discarding the existing set", () => {
    resetDocumentItemIds(new Set([1, 2]));
    addDocumentItemIds(new Set([2, 3]));
    expect([...getDocumentItemIds()].sort((a, b) => a - b)).toEqual([1, 2, 3]);
  });
});

describe("integration patch addCitation fast path", () => {
  function installFakeZotero(originalAddCitation = vi.fn()) {
    function Interface() {}
    Interface.prototype.addCitation = originalAddCitation;

    (globalThis as any).Zotero = {
      Integration: {
        displayDialog: vi.fn(),
        Interface,
      },
      log: vi.fn(),
    };

    return { Interface, originalAddCitation };
  }

  it("brings the existing InstantCite window forward before Zotero prepares citation IO", async () => {
    const { Interface } = installFakeZotero(vi.fn(async function () {}));
    patchCitationDialog();

    const session = {
      data: { prefs: { fieldType: "Field", delayCitationUpdates: false } },
      style: {},
      cite: vi.fn(async () => [{ field: {}, fieldIndex: 0 }]),
      updateDocument: vi.fn(),
    };
    const doc = {
      cursorInField: vi.fn(async () => null),
    };

    await Interface.prototype.addCitation.call({ _doc: doc, _session: session });

    expect(prepareSearchDialogForPendingCitation).toHaveBeenCalledTimes(1);
  });

  it("initializes the session before probing for an existing citation field", async () => {
    const originalAddCitation = vi.fn(async function () {});
    const { Interface } = installFakeZotero(originalAddCitation);
    patchCitationDialog();

    const session = {
      data: { prefs: { delayCitationUpdates: false } },
      init: vi.fn(async function () {
        session.data.prefs.fieldType = "Field";
      }),
      style: {},
      cite: vi.fn(async () => [{ field: {}, fieldIndex: 0 }]),
      updateDocument: vi.fn(),
    };
    const docField = { existing: true };
    const doc = {
      cursorInField: vi.fn(async (fieldType: string) => fieldType === "Field" ? docField : null),
    };

    await Interface.prototype.addCitation.call({ _doc: doc, _session: session });

    expect(session.init).toHaveBeenCalledBefore(doc.cursorInField as any);
    expect(doc.cursorInField).toHaveBeenCalledWith("Field");
    expect(session.cite).toHaveBeenCalledWith(docField);
    expect(session.updateDocument).toHaveBeenCalledTimes(1);
    expect(originalAddCitation).not.toHaveBeenCalled();
  });

  it("cites through the initialized session for new citations", async () => {
    const originalAddCitation = vi.fn(async function () {});
    const { Interface } = installFakeZotero(originalAddCitation);
    patchCitationDialog();

    const session = {
      data: { prefs: { fieldType: "Field", delayCitationUpdates: false } },
      init: vi.fn(async function () {}),
      style: {},
      cite: vi.fn(async () => [{ field: {}, fieldIndex: 0 }]),
      updateDocument: vi.fn(),
    };
    const doc = {
      cursorInField: vi.fn(async () => null),
    };

    await Interface.prototype.addCitation.call({ _doc: doc, _session: session });

    expect(session.init).toHaveBeenCalledWith(false, false);
    expect(session.cite).toHaveBeenCalledWith(null);
    expect(session.updateDocument).toHaveBeenCalledTimes(1);
    expect(originalAddCitation).not.toHaveBeenCalled();
  });

  it("loads the whole document's cited items for a new citation", async () => {
    resetDocumentItemIds(new Set());
    const { Interface } = installFakeZotero(vi.fn(async function () {}));
    patchCitationDialog();

    const session = {
      data: { prefs: { fieldType: "Field", delayCitationUpdates: false } },
      init: vi.fn(async function () {}),
      // Authoritative full-document map, available synchronously after init.
      citationsByItemID: { "42": [{}], "43": [{}] },
      style: {},
      cite: vi.fn(async () => [{ field: {}, fieldIndex: 0 }]),
      updateDocument: vi.fn(),
    };
    const doc = {
      // No existing field under the cursor → this is a brand-new citation.
      cursorInField: vi.fn(async () => null),
    };

    await Interface.prototype.addCitation.call({ _doc: doc, _session: session });

    expect([...getDocumentItemIds()].sort((a, b) => a - b)).toEqual([42, 43]);
    expect(session.cite).toHaveBeenCalledWith(null);
  });

  it("falls back to Zotero's original addCitation when the session is not ready", async () => {
    const originalAddCitation = vi.fn(async function () {});
    const { Interface } = installFakeZotero(originalAddCitation);
    patchCitationDialog();

    const session = {
      data: { prefs: {} },
      cite: vi.fn(),
      updateDocument: vi.fn(),
    };
    const doc = {
      cursorInField: vi.fn(async () => null),
    };

    await Interface.prototype.addCitation.call({ _doc: doc, _session: session });

    expect(originalAddCitation).toHaveBeenCalledTimes(1);
    expect(session.cite).not.toHaveBeenCalled();
  });

  afterEach(() => {
    unpatchCitationDialog();
    vi.clearAllMocks();
    delete (globalThis as any).Zotero;
  });

  describe("while the search window loads", () => {
    const tick = () => new Promise(r => setTimeout(r, 0));
    let loaded: () => void;
    beforeEach(() => {
      vi.mocked(prepareSearchDialogForPendingCitation).mockClear();
      vi.mocked(openSearchDialogForCitation).mockClear();
      vi.mocked(dialogWindowLoading).mockReturnValueOnce(new Promise<void>(r => { loaded = r; }));
    });
    const command = () => ({ _doc: { cursorInField: async () => null }, _session: { data: { prefs: {} }, init: async () => {}, cite: vi.fn(async () => []) } });

    it("does not close it for Add Citation, and drops a second command", async () => {
      const { Interface } = installFakeZotero(vi.fn());
      patchCitationDialog();
      const first = command(), second = command();
      const cmd = Interface.prototype.addCitation.call(first);
      await tick();
      expect(prepareSearchDialogForPendingCitation).not.toHaveBeenCalled();
      await Interface.prototype.addCitation.call(second);
      expect(second._session.cite).not.toHaveBeenCalled();
      loaded();
      await cmd;
      expect(prepareSearchDialogForPendingCitation).toHaveBeenCalledTimes(1);
      expect(first._session.cite).toHaveBeenCalledTimes(1);
    });

    it("does not replace it for an edit before it has loaded", async () => {
      installFakeZotero(vi.fn());
      patchCitationDialog();
      void (Zotero as any).Integration.displayDialog("x", "", { citation: { citationItems: [] } }, "citation");
      await tick();
      expect(openSearchDialogForCitation).not.toHaveBeenCalled();
      loaded();
      await tick();
      expect(openSearchDialogForCitation).toHaveBeenCalledTimes(1);
    });

    it("leaves both to Zotero when the add-on is disabled meanwhile", async () => {
      const originalAddCitation = vi.fn();
      const { Interface } = installFakeZotero(originalAddCitation);
      const originalDialog = (Zotero as any).Integration.displayDialog;
      patchCitationDialog();
      const cmd = Interface.prototype.addCitation.call(command());
      await tick();
      unpatchCitationDialog();
      loaded();
      await cmd;
      expect(originalAddCitation).toHaveBeenCalledTimes(1);

      patchCitationDialog();
      vi.mocked(dialogWindowLoading).mockReturnValueOnce(new Promise<void>(r => { loaded = r; }));
      const dialog = (Zotero as any).Integration.displayDialog("x", "", { citation: { citationItems: [] } }, "citation");
      await tick();
      unpatchCitationDialog();
      loaded();
      await dialog;
      expect(originalDialog).toHaveBeenCalledTimes(1);
      expect(openSearchDialogForCitation).not.toHaveBeenCalled();
    });
  });
});
