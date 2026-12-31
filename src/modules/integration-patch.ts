// Monkey-patch Zotero's citation dialog to use InstantCite instead
// When Word requests "Add Citation", we intercept displayDialog and show our UI

import { openSearchDialogForCitation, prepareSearchDialogForPendingCitation } from "./search-dialog";
import { dialogWindowLoading } from "./dialog-window-manager";
import { isInterceptCitations } from "./preferences";
import { config } from "../../package.json";
import { closeDocumentContext, documentBeingRead, openDocumentContext } from "./document-context";

type Patch = { addonID: string; owner: any; name: string; wrapper: Function; active: boolean; original: Function };
let patches: Patch[] = [];
let patchActive = false;
let overlayTimer: ReturnType<typeof setTimeout> | null = null;

// Guards against rapid re-entry into addCitation (Word integration can fire duplicate calls)
let addCitationInProgress = false;

/**
 * Replace a Zotero function. Another add-on may wrap ours later and keep calling
 * it, so once inactive it only passes the call through.
 */
function installPatch(owner: any, name: string, handler: (this: any, original: Function, args: any[]) => any) {
  let original = owner[name];
  // A wrapper of ours from a previous load is replaced, not stacked. The
  // WordCraft edition shares this code, so the add-on id tells whose it is.
  while (original._instantCitePatch?.addonID === config.addonID) {
    original._instantCitePatch.active = false;
    original = original._instantCitePatch.original;
  }
  const wrapper = function (this: any, ...args: any[]) {
    return patch.active ? handler.call(this, original, args) : original.apply(this, args);
  };
  const patch: Patch = { addonID: config.addonID, owner, name, wrapper, active: true, original };
  (wrapper as any)._instantCitePatch = patch;
  owner[name] = wrapper;
  patches.push(patch);
}

/** Zotero 7 passes no window type, so there the two citation dialogs are known by their address */
function isCitationDialog(url: unknown, windowType: unknown): boolean {
  if (windowType !== undefined) return windowType === "citation";
  return /\/integration\/(quickFormat|addCitationDialog)\.xhtml$/.test(String(url));
}

async function citeAndUpdateDocument(session: any, field: any) {
  const citations = await session.cite(field);
  if (!citations || citations.length === 0) return;

  if (session.data?.prefs?.delayCitationUpdates) {
    for (const citation of citations) {
      await session.writeDelayedCitation(citation.field ?? citation._field /* Zotero 7 */, citation);
    }
    return;
  }

  return session.updateDocument(0 /* FORCE_CITATIONS_FALSE */, false, false);
}

export function patchCitationDialog() {
  if (patchActive) return;

  const integration = (Zotero as any).Integration;
  if (!integration || !integration.displayDialog) {
    Zotero.log("[InstantCite] Zotero.Integration.displayDialog not found, skipping patch");
    return;
  }

  // Patch 1: Intercept displayDialog to show InstantCite instead of native citation dialog
  installPatch(integration, "displayDialog", async function (original, args) {
    const [url, mode, io, windowType] = args;
    if (isCitationDialog(url, windowType) && isInterceptCitations()) {
      Zotero.log("[InstantCite] Intercepting citation dialog, mode=" + mode);
      try {
        // Every citation command comes through here, whichever the word processor sends
        openDocumentContext(io);
        const loading = dialogWindowLoading();
        if (loading) {
          await loading;
          // Disabled meanwhile: Zotero's own dialog takes the citation
          if (!patchActive) {
            closeDocumentContext(io);
            return original.apply(this, args);
          }
        }
        return await showInstantCiteForCitation(io);
      } catch (err) {
        Zotero.log("[InstantCite] Error in citation intercept: " + err);
        closeDocumentContext(io);
        return original.apply(this, args);
      }
    }
    return original.apply(this, args);
  });

  // Patch 2: Make addCitation auto-edit when cursor is in existing citation field
  // Without this, Zotero shows "Replace this Zotero field?" prompt instead of editing
  patchAddCitationAutoEdit();

  patchActive = true;
  Zotero.log("[InstantCite] Citation dialog patch installed");
}

/**
 * Patch addCitation to behave like addEditCitation when cursor is in existing field.
 *
 * Zotero's addCitation() calls cite(null) → addField() which shows "Replace?" prompt.
 * But addEditCitation() calls cite(docField) which edits the existing citation.
 * We make addCitation check for existing field first, like addEditCitation does.
 */
function patchAddCitationAutoEdit() {
  try {
    const InterfaceProto = (Zotero as any).Integration?.Interface?.prototype;
    if (!InterfaceProto?.addCitation) {
      Zotero.log("[InstantCite] Integration.Interface.prototype.addCitation not found, skipping auto-edit patch");
      return;
    }

    installPatch(InterfaceProto, "addCitation", async function (original, args) {
      if (!isInterceptCitations()) {
        return original.apply(this, args);
      }

      // Guard: prevent re-entry while the current Word integration command is active.
      if (addCitationInProgress) {
        Zotero.log("[InstantCite] addCitation blocked: already in progress");
        (Zotero as any).Integration.currentWindow?.focus?.();
        return;
      }
      addCitationInProgress = true;

      try {
        const loading = dialogWindowLoading();
        if (loading) {
          await loading;
          if (!patchActive) return await original.apply(this, args);
        }
        if (prepareSearchDialogForPendingCitation() === "kept") return;
        if (typeof this._session?.init !== "function") {
          Zotero.log("[InstantCite] addCitation fallback: session.init not available");
          return await original.apply(this, args);
        }

        await this._session.init(false, false);

        let docField = null;
        try {
          docField = await this._doc.cursorInField(this._session.data.prefs['fieldType']);
        } catch (err) {
          Zotero.log("[InstantCite] cursorInField failed, adding new citation: " + err);
        }
        if (!docField) {
          return await citeAndUpdateDocument(this._session, null);
        }

        // Cursor in an existing field: edit via cite(docField). Do not fall back
        // to original addCitation here, because that can add/replace instead of
        // editing the selected citation.
        Zotero.log("[InstantCite] Cursor in existing field, auto-editing instead of replacing");
        return await citeAndUpdateDocument(this._session, docField);
      } finally {
        addCitationInProgress = false;
      }
    });

    Zotero.log("[InstantCite] addCitation auto-edit patch installed");
  } catch (err) {
    Zotero.log("[InstantCite] Failed to install addCitation patch: " + err);
  }
}

export function unpatchCitationDialog() {
  if (!patchActive) return;

  for (const patch of patches) {
    patch.active = false;
    // Wrapped by another add-on meanwhile: its function stays in place
    if (patch.owner[patch.name] === patch.wrapper) patch.owner[patch.name] = patch.original;
  }
  patches = [];

  if (overlayTimer) { clearTimeout(overlayTimer); overlayTimer = null; }
  addCitationInProgress = false;
  patchActive = false;
}

/** Hand the citation back to Zotero, which goes on to write in the document at once */
function handBack(send: () => void) {
  const reading = documentBeingRead();
  if (!reading) return send();
  void reading.then(send).catch(err => Zotero.log("[InstantCite] The citation could not be handed back: " + err));
}

async function showInstantCiteForCitation(io: any): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // No time limit: closing the dialog in any way cancels the citation, and a
    // timer would throw away a citation that takes long to put together.
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      closeDocumentContext(io);
      resolve();
    };

    // Called by search-dialog when user clicks "Cite Selected"
    const acceptCitation = (citationItems: Array<Record<string, any>>) => {
      if (settled) {
        Zotero.log("[InstantCite] WARNING: acceptCitation called but session already settled! "
          + citationItems.length + " items DROPPED. This means cancel/close ran before cite completed.");
        return;
      }
      Zotero.log("[InstantCite] acceptCitation: " + citationItems.length + " items, ids=" + citationItems.map(i => i.id).join(","));
      const before = io.citation.citationItems;
      try {
        io.citation.citationItems = citationItems;
        if (typeof io.accept === "function") handBack(() => io.accept());
      } catch (err) {
        // Not taken: the citation stays open, for a retry or a cancel
        io.citation.citationItems = before;
        throw err;
      }
      finish();
    };

    // Called when dialog closes without accepting (cancel/close/escape)
    const cancelCitation = () => {
      if (!settled) {
        Zotero.log("[InstantCite] cancelCitation called");
        try {
          if (typeof io.cancel === "function") {
            handBack(() => io.cancel());
          } else {
            // Zotero 7, as its own dialog does: an empty list means "cancelled",
            // and a citation that was already in the document is left as it is
            io.citation.citationItems = [];
            io.accept();
          }
        } catch (err) {
          Zotero.log("[InstantCite] Cancelling the citation failed: " + err);
        }
        finish();
        if (!patchActive) return;
        // Force-close green progress bar overlay
        try {
          if (overlayTimer) clearTimeout(overlayTimer);
          overlayTimer = setTimeout(() => {
            overlayTimer = null;
            try {
              (Zotero as any).hideZoteroPaneOverlays?.();
            } catch { /* ignore */ }
            const mainWin = Zotero.getMainWindow();
            if (mainWin) {
              const overlay = mainWin.document.getElementById("zotero-overlay");
              if (overlay) (overlay as HTMLElement).style.display = "none";
            }
          }, 300);
        } catch { /* ignore */ }
      }
    };

    // Deep-copy existing citation items NOW before Zotero clears them
    const existingItems = (io?.citation?.citationItems ?? []).map((item: any) => ({ ...item }));

    try {
      openSearchDialogForCitation(io, existingItems, acceptCitation, cancelCitation);
    } catch (err) {
      Zotero.log("[InstantCite] Could not open the citation dialog: " + err);
      settled = true;
      reject(err); // Zotero's own dialog takes over, with the citation as it was
    }
  });
}
