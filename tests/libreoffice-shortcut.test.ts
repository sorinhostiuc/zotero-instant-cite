import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildLibreOfficeAcceleratorItemPath,
  buildLibreOfficeAcceleratorItemXml,
  buildLibreOfficeCheckScript,
  getLibreOfficeCommand,
  getLibreOfficeManualInstructions,
  getLibreOfficeProfileCandidates,
  installLibreOfficeShortcut,
  parseLibreOfficeShortcut,
  rewriteLibreOfficeRegistryXml,
  uninstallLibreOfficeShortcut,
} from "../src/modules/libreoffice-shortcut";

const LO_COMMAND = getLibreOfficeCommand();

const WRITER = "/org.openoffice.Office.Accelerators/PrimaryKeys/Modules/org.openoffice.Office.Accelerators:Module['com.sun.star.text.TextDocument']";

const baseRegistry = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <item oor:path="/org.openoffice.Office.Accelerators/PrimaryKeys/Global">
    <node oor:name="A_MOD1" oor:op="replace"><prop oor:name="Command"><value xml:lang="en-US">.uno:SelectAll</value></prop></node>
    <node oor:name="Z_MOD1" oor:op="replace"><prop oor:name="Command"><value xml:lang="en-US">${LO_COMMAND}</value></prop></node>
  </item>
</oor:items>`;

describe("LibreOffice shortcut helpers", () => {
  it("parses Ctrl+Shift+I into the global accelerator node name", () => {
    expect(parseLibreOfficeShortcut("Ctrl+Shift+I")).toEqual({
      keyName: "I",
      accelNodeName: "I_SHIFT_MOD1",
    });
  });

  it("maps macOS Command and Control to distinct LibreOffice modifiers", () => {
    expect(parseLibreOfficeShortcut("Cmd+Shift+I", "macos").accelNodeName).toBe("I_SHIFT_MOD1");
    expect(parseLibreOfficeShortcut("Ctrl+Shift+I", "macos").accelNodeName).toBe("I_SHIFT_MOD3");
    expect(parseLibreOfficeShortcut("Command+Option+I", "macos").accelNodeName).toBe("I_MOD1_MOD2");
  });

  it("builds platform-specific LibreOffice profile candidates", () => {
    const join = (...parts: string[]) => parts.join("/").replace(/\/+/g, "/");

    expect(getLibreOfficeProfileCandidates("windows", "C:/Users/me", "C:/Users/me/AppData/Roaming", join)).toEqual([
      "C:/Users/me/AppData/Roaming/LibreOffice/4/user/registrymodifications.xcu",
    ]);
    expect(getLibreOfficeProfileCandidates("macos", "/Users/me", undefined, join)).toEqual([
      "/Users/me/Library/Application Support/LibreOffice/4/user/registrymodifications.xcu",
    ]);
    expect(getLibreOfficeProfileCandidates("linux", "/home/me", undefined, join)).toEqual([
      "/home/me/.config/libreoffice/4/user/registrymodifications.xcu",
      "/home/me/.var/app/org.libreoffice.LibreOffice/config/libreoffice/4/user/registrymodifications.xcu",
    ]);
  });

  it("binds in Writer, whose own shortcuts win over the global ones", () => {
    expect(buildLibreOfficeAcceleratorItemPath()).toBe(WRITER);
  });

  it("builds the accelerator XML item for the Zotero command", () => {
    const xml = buildLibreOfficeAcceleratorItemXml("Ctrl+Shift+I", LO_COMMAND);
    expect(xml).toContain(`oor:path="${WRITER}"`);
    expect(xml).toContain('oor:name="I_SHIFT_MOD1"');
    expect(xml).toContain(LO_COMMAND);
  });

  it("writes a new global binding and removes duplicate command bindings elsewhere", () => {
    const result = rewriteLibreOfficeRegistryXml(baseRegistry, "Ctrl+Shift+I", LO_COMMAND, "install");

    expect(result.conflict).toBeUndefined();
    expect(result.changed).toBe(true);
    expect(result.xml).toContain(`oor:path="${WRITER}"`);
    expect(result.xml).toContain('oor:name="I_SHIFT_MOD1"');
    expect(result.xml).toContain(LO_COMMAND);
    expect(result.xml).not.toContain('oor:name="Z_MOD1"');
  });

  it("migrates legacy accelerator entries to the current LibreOffice format", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <item oor:path="/org.openoffice.Office.Accelerators/PrimaryKeys/Global/I_SHIFT_MOD1/Command"><value xml:lang="en-US">${LO_COMMAND}</value></item>
</oor:items>`;
    const result = rewriteLibreOfficeRegistryXml(xml, "Ctrl+Shift+I", LO_COMMAND, "install");

    expect(result.changed).toBe(true);
    expect(result.xml).toContain(`oor:path="${WRITER}"`);
    expect(result.xml).toContain('oor:name="I_SHIFT_MOD1"');
    expect(result.xml).not.toContain('Global/I_SHIFT_MOD1/Command"><value xml:lang="en-US">');
  });

  it("refuses to overwrite a different command bound to the same shortcut", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <item oor:path="/org.openoffice.Office.Accelerators/PrimaryKeys/Global">
    <node oor:name="I_SHIFT_MOD1" oor:op="replace"><prop oor:name="Command"><value xml:lang="en-US">.uno:OtherCommand</value></prop></node>
  </item>
</oor:items>`;
    const result = rewriteLibreOfficeRegistryXml(xml, "Ctrl+Shift+I", LO_COMMAND, "install");

    expect(result.changed).toBe(false);
    expect(result.conflict).toContain("Shortcut Ctrl+Shift+I is already bound to .uno:OtherCommand.");
  });

  it("removes the InstantCite binding without touching unrelated accelerators", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <item oor:path="/org.openoffice.Office.Accelerators/PrimaryKeys/Global">
    <node oor:name="I_SHIFT_MOD1" oor:op="replace"><prop oor:name="Command"><value xml:lang="en-US">${LO_COMMAND}</value></prop></node>
    <node oor:name="A_MOD1" oor:op="replace"><prop oor:name="Command"><value xml:lang="en-US">.uno:SelectAll</value></prop></node>
  </item>
</oor:items>`;
    const result = rewriteLibreOfficeRegistryXml(xml, "Ctrl+Shift+I", LO_COMMAND, "uninstall");

    expect(result.conflict).toBeUndefined();
    expect(result.changed).toBe(true);
    expect(result.xml).not.toContain(LO_COMMAND);
    expect(result.xml).toContain('.uno:SelectAll');
  });

  it("describes the manual installation steps and command URL", () => {
    const text = getLibreOfficeManualInstructions("Ctrl+Shift+I");
    expect(text).toContain("Tools → Customize → Keyboard");
    expect(text).toContain(LO_COMMAND);
  });

  it("leaves every other byte of the profile alone and undoes itself", () => {
    const other = `<item oor:path="${WRITER}"><node oor:name="K_MOD1" oor:op="remove"/><node oor:name="J_MOD1" oor:op="replace"><prop oor:name="Command"><value xml:lang="en-US">.uno:A</value><value xml:lang="ro">.uno:B</value></prop></node></item>\n`;
    const xml = baseRegistry.replace(/ *<node oor:name="Z_MOD1".*\n/, "").replace("</oor:items>", other + "</oor:items>");
    const installed = rewriteLibreOfficeRegistryXml(xml, "Ctrl+Shift+I");
    expect(installed.xml).toContain(other);
    expect(rewriteLibreOfficeRegistryXml(installed.xml, "Ctrl+Shift+I").changed).toBe(false);
    expect(rewriteLibreOfficeRegistryXml(installed.xml, "", LO_COMMAND, "uninstall").xml).toBe(xml);
  });

  it("recognises the per-key form LibreOffice writes itself", () => {
    const item = (command: string) => baseRegistry.replace("</oor:items>",
      `<item oor:path="${WRITER}/org.openoffice.Office.Accelerators:Key['I_SHIFT_MOD1']/Command"><value xml:lang="en-US">${command}</value></item>\n</oor:items>`);
    expect(rewriteLibreOfficeRegistryXml(item(".uno:Mine"), "Ctrl+Shift+I").conflict).toContain(".uno:Mine");
    expect(rewriteLibreOfficeRegistryXml(item(LO_COMMAND), "", LO_COMMAND, "uninstall").xml).not.toContain(LO_COMMAND);
  });

  it("rejects shortcuts that would break typing or basic commands", () => {
    for (const bad of ["Shift+I", "Ctrl+S", "Ctrl+Foo", "Ctrl+Shift", "I"]) {
      expect(() => parseLibreOfficeShortcut(bad, "windows"), bad).toThrow();
    }
    expect(parseLibreOfficeShortcut("Ctrl+Alt+I", "windows").accelNodeName).toBe("I_MOD1_MOD2");
    expect(parseLibreOfficeShortcut("Shift+F9", "windows").accelNodeName).toBe("F9_SHIFT");
  });

  it("never closes or kills LibreOffice", () => {
    expect(buildLibreOfficeCheckScript("C:\\it's\\r.txt")).toContain("'C:\\it''s\\r.txt'");
    expect(buildLibreOfficeCheckScript("x")).not.toMatch(/Stop-Process|CloseMainWindow/);
  });
});

describe("LibreOffice shortcut installation", () => {
  const files = new Map<string, string>();
  const profile = "C:/Roaming/LibreOffice/4/user/registrymodifications.xcu";
  let state = "STOPPED";
  const g = globalThis as any;
  const saved = { Zotero: g.Zotero, Services: g.Services, Components: g.Components, PathUtils: g.PathUtils, IOUtils: g.IOUtils };

  beforeEach(() => {
    files.clear();
    files.set(profile, baseRegistry);
    state = "STOPPED";
    const prefs = new Map<string, unknown>();
    g.Components = { interfaces: {} };
    g.Services = { dirsvc: { get: (name: string) => ({ path: name === "AppData" ? "C:/Roaming" : "C:/" + name }) }, appinfo: { OS: "WINNT" } };
    g.PathUtils = { join: (...parts: string[]) => parts.join("/") };
    g.IOUtils = {
      remove: vi.fn(async (path: string) => { files.delete(path); }),
      writeUTF8: vi.fn(async (path: string, text: string) => { files.set(path, text); }),
    };
    g.Zotero = {
      isWin: true, log: () => {}, debug: () => {},
      Prefs: { get: (k: string) => prefs.get(k), set: (k: string, v: unknown) => prefs.set(k, v) },
      getTempDirectory: () => ({ path: "C:/tmp" }),
      File: {
        getContentsAsync: async (path: string) => { if (!files.has(path)) throw new Error("missing"); return files.get(path); },
        putContentsAsync: async (path: string, text: string) => { files.set(path, text); },
      },
      Utilities: { Internal: { exec: async () => { files.set("C:/tmp/instantcite_libreoffice_check_result.txt", state); return true; } } },
    };
  });
  afterEach(() => { Object.assign(g, saved); });

  it("installs and removes the shortcut", async () => {
    const installed = await installLibreOfficeShortcut("Ctrl+Shift+I");
    expect(installed.message).toContain("installed in LibreOffice Writer");
    expect(files.get(profile)).toContain(`oor:path="${WRITER}"`);
    expect((await uninstallLibreOfficeShortcut()).success).toBe(true);
    expect(files.get(profile)).not.toContain(LO_COMMAND);
  });

  it("asks the user to close LibreOffice and changes nothing while it runs", async () => {
    state = "RUNNING";
    const result = await installLibreOfficeShortcut("Ctrl+Shift+I");
    expect(result.success).toBe(false);
    expect(result.message).toContain("LibreOffice is open");
    expect(files.get(profile)).toBe(baseRegistry);
  });
});
