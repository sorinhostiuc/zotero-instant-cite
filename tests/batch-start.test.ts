import { expect, it, vi } from "vitest";
import { runBatchAutoUpdateWithUI } from "../src/modules/auto-updater";
import { installFiles, installZotero } from "./meta-helpers";

it("a second click while the library is being counted does not start a second run", async () => {
  installZotero([]);
  installFiles(new Map());
  const alert = vi.fn();
  Object.assign((globalThis as any).Zotero, {
    getMainWindow: () => ({}),
    Search: class { addCondition() {} async search() { return []; } },
  });
  vi.stubGlobal("Services", { prompt: { alert } });
  await Promise.all([runBatchAutoUpdateWithUI(), runBatchAutoUpdateWithUI()]);
  expect(alert).toHaveBeenCalledTimes(1);
  await runBatchAutoUpdateWithUI();
  expect(alert).toHaveBeenCalledTimes(2);
});
