/**
 * Zotero InstantCite - Bootstrap entry point
 * Based on windingwind/zotero-plugin-template pattern (Zotero 7, 9 and later)
 */

var chromeHandle;

// Zotero 8 keeps about 100 MB of memory for every document in which one cites
// with a style such as APA, also without add-ons, until Zotero is closed. The manifest can only give a range of
// versions, so 8 is left out here.
function isUnsupportedZotero() {
  return /^8\./.test(Zotero.version);
}

function showUnsupportedNotice() {
  try {
    if (!Zotero.getMainWindow()) return;
    var notice = new Zotero.ProgressWindow({ closeOnClick: true });
    notice.changeHeadline("Instant Cite is off");
    notice.addDescription("It does not run on Zotero 8. Update Zotero to version 9 or later to use it.");
    notice.show();
    notice.startCloseTimer(10000);
  } catch (e) {
    Zotero.log("[InstantCite] Notice not shown: " + e);
  }
}

function install(data, reason) {}

async function startup({ id, version, resourceURI, rootURI }, reason) {
  if (isUnsupportedZotero()) {
    Zotero.log("[InstantCite] Not started: Zotero " + Zotero.version + " is not supported");
    showUnsupportedNotice();
    return;
  }
  var aomStartup = Components.classes[
    "@mozilla.org/addons/addon-manager-startup;1"
  ].getService(Components.interfaces.amIAddonManagerStartup);
  var manifestURI = Services.io.newURI(rootURI + "manifest.json");
  chromeHandle = aomStartup.registerChrome(manifestURI, [
    ["content", "__addonRef__", rootURI + "chrome/content/"],
    ["locale", "__addonRef__", "en-US", rootURI + "chrome/locale/en-US/"],
    ["locale", "__addonRef__", "ro-RO", rootURI + "chrome/locale/ro-RO/"],
  ]);

  try {
    Services.scriptloader.loadSubScript(rootURI + "index.js");
    await Zotero.__addonInstance__.hooks.onStartup();
  } catch (e) {
    // Components.utils.reportError deprecated in newer Gecko — use console.error fallback
    try { Components.utils.reportError(e); } catch (_) { console.error("[InstantCite] Startup error:", e); }
    // Zotero does not call shutdown for an add-on that failed to start.
    try { Zotero.__addonInstance__?.hooks?.onShutdown(); } catch (_) { /* reported above */ }
    releaseChrome();
    throw e;
  }
}

async function onMainWindowLoad({ window }, reason) {
  if (isUnsupportedZotero()) return showUnsupportedNotice();
  await Zotero.__addonInstance__?.hooks?.onMainWindowLoad({ window });
}

async function onMainWindowUnload({ window }, reason) {
  await Zotero.__addonInstance__?.hooks?.onMainWindowUnload({ window });
}

async function shutdown({ id, version, resourceURI, rootURI }, reason) {
  if (reason === APP_SHUTDOWN) {
    return;
  }

  try {
    await Zotero.__addonInstance__?.hooks?.onShutdown();
  } finally {
    releaseChrome();
  }
}

function releaseChrome() {
  if (chromeHandle) {
    chromeHandle.destruct();
    chromeHandle = null;
  }
}

async function uninstall(data, reason) {}
