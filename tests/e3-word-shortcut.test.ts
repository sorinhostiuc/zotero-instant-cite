import { describe, expect, it } from "vitest";
import { buildUninstallPsScript, parseShortcut } from "../src/modules/word-shortcut";

describe("INT-06: the shortcut for Word", () => {
  it.each([
    ["Ctrl+Shift+I", [512, 256, 73]], ["Control+Alt+Z", [512, 1024, 90]], ["ctrl+shift+9", [512, 256, 57]],
    ["Ctrl+Shift+F9", [512, 256, 120]], ["Ctrl+F16", [512, 127]], ["Shift+F5", [256, 116]], ["Ctrl+Alt+Insert", [512, 1024, 45]],
  ])("%s keeps every part", (shortcut, codes) => expect(parseShortcut(shortcut)).toEqual(codes));

  it.each(["Ctrl+Shift+F17", "Ctrl+Shift+Home", "Ctrl+Shift", "Ctrl+Super+I", "Shift+I", "I", "Ctrl+", ""])(
    "refuses %j instead of binding other keys", shortcut => expect(parseShortcut(shortcut)).toEqual([]));

  it("removes the installed combination, and only from Instant Cite's commands", () => {
    const script = buildUninstallPsScript("C:\\Temp\\r.txt", parseShortcut("Ctrl+Alt+Z"));
    expect(script).toContain("$keyCodePart2 = 1024");
    expect(script).toContain("$keyCodePart3 = 90");
    expect(script).not.toContain("= 73");
    expect(script).toMatch(/KeyCode -eq \$keyCode -and \$kb\.Command -match '[^']*InstantCiteAddCitation'/);
  });
});
