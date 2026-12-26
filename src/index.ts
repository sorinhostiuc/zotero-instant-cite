import Addon from "./addon";
import * as hooks from "./hooks";

// Always replace: up to 0.6.21 the instance survived an update, so the new
// version's code never ran until Zotero was restarted.
const addon = new Addon();
Zotero.InstantCite = addon;
// Expose lifecycle hooks for bootstrap.js
(Zotero.InstantCite as any).hooks = hooks;
