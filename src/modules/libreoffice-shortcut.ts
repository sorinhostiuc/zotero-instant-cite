/**
 * Install a keyboard shortcut in LibreOffice that triggers
 * Zotero's "Add/Edit Citation" command.
 *
 * LibreOffice stores accelerator bindings in the user profile's
 * registrymodifications.xcu file under Office.Accelerators.
 * Supports Windows, macOS, and Linux.
 */

import { getDefaultLibreOfficeShortcut, getPref, setPref } from "./preferences";
import { detectPlatform, type InstantCitePlatform } from "./platform";

const LO_COMMAND = "service:org.zotero.integration.ooo.ZoteroOpenOfficeIntegration?addEditCitation";
const LO_PROFILE_SEGMENTS = ["LibreOffice", "4", "user", "registrymodifications.xcu"];
const PRIMARY_KEYS = "/org.openoffice.Office.Accelerators/PrimaryKeys/";
const WRITER_MODULE = "com.sun.star.text.TextDocument";
// Writer's own bindings win over the global ones, and Writer already uses Ctrl+Shift+I
// (.uno:SelectTextMode), so a global binding would never fire there.
const WRITER_PATH = `${PRIMARY_KEYS}Modules/org.openoffice.Office.Accelerators:Module['${WRITER_MODULE}']`;

const ITEM_REGEX = /<item\s+oor:path="([^"]+)"\s*>([\s\S]*?)<\/item>[ \t]*\r?\n?/g;
const NODE_REGEX = /<node\s+oor:name="([^"]+)"[^>]*?(?:\/>|>([\s\S]*?)<\/node>)[ \t]*\r?\n?/g;
const KEY_REGEX = /^(?:[A-Z0-9]|F(?:[1-9]|1\d|2[0-4])|INSERT)$/;
// Ctrl+letter commands nobody wants to lose in a text document
const ESSENTIAL_KEYS = new Set([..."ABCFINOPQSUVWXYZ"].map(key => key + "_MOD1"));

interface ParsedShortcut {
  keyName: string;
  accelNodeName: string;
}

interface RegistryRewriteResult {
  xml: string;
  changed: boolean;
  conflict?: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function decodeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, "\"")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

function normalizeKeyToken(token: string): string {
  return token.trim().replace(/\s+/g, "").toUpperCase();
}

function normalizeModifierToken(
  token: string,
  platform: InstantCitePlatform,
): "SHIFT" | "MOD1" | "MOD2" | "MOD3" {
  const lower = token.trim().toLowerCase();
  if (lower === "shift") return "SHIFT";
  if (lower === "cmd" || lower === "command") return "MOD1";
  if (lower === "ctrl" || lower === "control") return platform === "macos" ? "MOD3" : "MOD1";
  if (lower === "alt" || lower === "option") return "MOD2";
  throw new Error("Unsupported modifier in shortcut: " + token);
}

function buildShortcutPieces(
  shortcut: string,
  platform: InstantCitePlatform,
): { keyName: string; parts: string[] } {
  const pieces = shortcut
    .split("+")
    .map(piece => piece.trim())
    .filter(Boolean);

  if (pieces.length < 2) {
    throw new Error("Invalid shortcut: " + shortcut + ". Use format like Ctrl+Shift+I.");
  }

  const keyPart = pieces[pieces.length - 1];
  const modifierNames = new Set(["ctrl", "control", "cmd", "command", "shift", "alt", "option"]);
  if (modifierNames.has(keyPart.toLowerCase())) {
    throw new Error("Invalid shortcut: " + shortcut + ". The last token must be the key, not a modifier.");
  }

  const keyName = normalizeKeyToken(keyPart);

  const modifiers = new Set(
    pieces.slice(0, -1).map(piece => normalizeModifierToken(piece, platform)),
  );

  if (!KEY_REGEX.test(keyName)) {
    throw new Error("Unsupported key in shortcut: " + keyPart + ". Use a letter, a digit, Insert or F1 to F24.");
  }
  const isFunctionKey = /^F\d/.test(keyName);
  if (!isFunctionKey && [...modifiers].every(modifier => modifier === "SHIFT")) {
    throw new Error("Invalid shortcut: " + shortcut + ". Add Ctrl, Cmd or Alt.");
  }

  const orderedParts = [keyName];
  for (const modifier of ["SHIFT", "MOD1", "MOD2", "MOD3"] as const) {
    if (modifiers.has(modifier)) orderedParts.push(modifier);
  }

  if (ESSENTIAL_KEYS.has(orderedParts.join("_"))) {
    throw new Error("Shortcut " + shortcut + " is a basic LibreOffice command. Choose another one, for example Ctrl+Shift+I.");
  }

  return { keyName, parts: orderedParts };
}

function buildItemXml(shortcut: string, command: string, platform: InstantCitePlatform): string {
  const { accelNodeName } = parseLibreOfficeShortcut(shortcut, platform);
  return `<item oor:path="${WRITER_PATH}"><node oor:name="${accelNodeName}" oor:op="replace">`
    + `<prop oor:name="Command" oor:op="fuse"><value xml:lang="en-US">${escapeXml(command)}</value></prop></node></item>`;
}

function readCommands(xml: string): string[] {
  return [...xml.matchAll(/<value[^>]*>([\s\S]*?)<\/value>/g)]
    .map(match => decodeXml(match[1].trim()))
    .filter(Boolean);
}

/**
 * Only our own bindings are added or removed; every other byte of the profile stays as it was.
 * LibreOffice stores a binding either as a <node> in the item of its scope, or as an item
 * whose path ends in the key: .../Global/I_SHIFT_MOD1/Command or ...:Key['I_SHIFT_MOD1']/Command.
 */
function rewriteRegistryXml(
  xml: string,
  shortcut: string,
  command: string,
  mode: "install" | "uninstall",
  platform: InstantCitePlatform,
): RegistryRewriteResult {
  const closingIndex = xml.lastIndexOf("</oor:items>");
  if (closingIndex === -1) {
    throw new Error("LibreOffice registry file is malformed.");
  }

  const target = mode === "install" ? parseLibreOfficeShortcut(shortcut, platform).accelNodeName : "";
  let conflict: string | undefined;
  let removed = 0;
  let inPlace = 0;

  /** Returns true when the binding is ours and has to go. */
  const isOurs = (scope: string, key: string, commands: string[]): boolean => {
    if (commands.includes(command)) {
      removed++;
      if (scope === WRITER_MODULE && key === target) inPlace++;
      return true;
    }
    if (key === target && commands.length && (scope === "Global" || scope === WRITER_MODULE)) {
      conflict = commands[0];
    }
    return false;
  };

  const cleaned = xml.slice(0, closingIndex).replace(ITEM_REGEX, (block: string, rawPath: string, body: string) => {
    const path = decodeXml(rawPath);
    if (!path.startsWith(PRIMARY_KEYS)) return block;
    const segments = path.slice(PRIMARY_KEYS.length).split("/")
      .map(segment => segment.match(/\['([^']+)'\]$/)?.[1] ?? segment);
    const scope = segments[0] === "Modules" ? segments[1] : segments[0];
    const key = segments[segments[0] === "Modules" ? 2 : 1];
    if (!scope) return block;

    if (key) return isOurs(scope, key, readCommands(body)) ? "" : block;

    const before = removed;
    const kept = body.replace(NODE_REGEX, (node: string, name: string, inner = "") =>
      isOurs(scope, name, readCommands(inner)) ? "" : node);
    if (removed === before) return block;
    return kept.trim() ? block.replace(body, () => kept) : "";
  });

  if (conflict) {
    return {
      xml,
      changed: false,
      conflict: "Shortcut " + shortcut + " is already bound to " + conflict + ".",
    };
  }
  if (mode === "uninstall" ? removed === 0 : removed === 1 && inPlace === 1) {
    return { xml, changed: false };
  }

  const added = mode === "install"
    ? (/\n\s*$/.test(cleaned) ? "" : "\n") + buildItemXml(shortcut, command, platform) + "\n"
    : "";
  return { xml: cleaned + added + xml.slice(closingIndex), changed: true };
}

export function getLibreOfficeProfileCandidates(
  platform: InstantCitePlatform,
  homeDir: string,
  appDataDir?: string,
  joiner: (...parts: string[]) => string = (...parts) => PathUtils.join(...parts),
): string[] {
  if (platform === "windows") {
    return appDataDir ? [joiner(appDataDir, ...LO_PROFILE_SEGMENTS)] : [];
  }
  if (platform === "macos") {
    return [joiner(homeDir, "Library", "Application Support", ...LO_PROFILE_SEGMENTS)];
  }
  if (platform === "linux") {
    return [
      joiner(homeDir, ".config", "libreoffice", "4", "user", "registrymodifications.xcu"),
      joiner(homeDir, ".var", "app", "org.libreoffice.LibreOffice", "config", "libreoffice", "4", "user", "registrymodifications.xcu"),
    ];
  }
  return [];
}

function getRuntimeProfileCandidates(platform: InstantCitePlatform): string[] {
  const homeDir = Services.dirsvc.get("Home", Components.interfaces.nsIFile).path;
  let appDataDir: string | undefined;
  if (platform === "windows") {
    appDataDir = Services.dirsvc.get("AppData", Components.interfaces.nsIFile).path;
  }
  return getLibreOfficeProfileCandidates(platform, homeDir, appDataDir);
}

async function readProfileFile(path: string): Promise<string> {
  return Zotero.File.getContentsAsync(path) as Promise<string>;
}

async function readFirstProfile(candidates: string[]): Promise<{ path: string; contents: string } | null> {
  for (const path of candidates) {
    try {
      return { path, contents: await readProfileFile(path) };
    } catch {
      // Try the next supported profile location.
    }
  }
  return null;
}

/** Written to a temporary file first, so a failure cannot leave a half-written profile. */
async function writeProfileFile(path: string, contents: string): Promise<void> {
  await IOUtils.writeUTF8(path, contents, { tmpPath: path + ".instantcite.tmp" });
}

async function runPowerShell(script: string, resultFileName: string): Promise<string> {
  const tempDir = Zotero.getTempDirectory().path;
  const scriptPath = PathUtils.join(tempDir, "instantcite_libreoffice.ps1");
  const resultPath = PathUtils.join(tempDir, resultFileName);

  try {
    await IOUtils.remove(resultPath);
  } catch {
    // Ignore missing result files.
  }

  await Zotero.File.putContentsAsync(scriptPath, script);

  let winDir: string;
  try {
    winDir = Services.dirsvc.get("WinD", Components.interfaces.nsIFile).path;
  } catch {
    winDir = "C:\\Windows";
  }

  const psPath = PathUtils.join(winDir, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const args = [
    "-NoProfile",
    "-WindowStyle", "Hidden",
    "-ExecutionPolicy", "Bypass",
    "-File", scriptPath,
  ];

  try {
    await Zotero.Utilities.Internal.exec(psPath, args);
  } catch (execErr: any) {
    return "ERROR|PowerShell failed: " + (execErr.message || execErr);
  }

  try {
    const result = await Zotero.File.getContentsAsync(resultPath) as string;
    return result.trim();
  } catch {
    return "ERROR|Could not read result file. PowerShell may have failed to start.";
  }
}

/** PowerShell script that reports whether LibreOffice is running. */
export function buildLibreOfficeCheckScript(resultPath: string): string {
  return `
$ErrorActionPreference = 'Stop'
$resultFile = '${resultPath.replace(/'/g, "''")}'
try {
    $running = @(Get-Process -Name soffice, soffice.bin -ErrorAction SilentlyContinue).Count -gt 0
    $answer = if ($running) { 'RUNNING' } else { 'STOPPED' }
    [IO.File]::WriteAllText($resultFile, $answer)
} catch {
    [IO.File]::WriteAllText($resultFile, 'ERROR|' + $_.Exception.Message)
}
`;
}

async function isLibreOfficeRunning(platform: InstantCitePlatform): Promise<boolean> {
  if (platform === "windows") {
    const resultFileName = "instantcite_libreoffice_check_result.txt";
    const resultPath = PathUtils.join(Zotero.getTempDirectory().path, resultFileName);
    const result = await runPowerShell(buildLibreOfficeCheckScript(resultPath), resultFileName);
    if (result === "RUNNING") return true;
    if (result === "STOPPED") return false;
    throw new Error(result.replace(/^ERROR\|/, ""));
  }

  for (const name of ["soffice", "soffice.bin"]) {
    try {
      // pgrep exits with status 1 when nothing matches
      if (await Zotero.Utilities.Internal.exec("/usr/bin/pgrep", ["-x", name]) === true) return true;
    } catch {
      // not running
    }
  }
  return false;
}

/**
 * LibreOffice rewrites its profile when it exits, which would undo the change. It is never
 * closed from here: it may hold unsaved documents.
 */
async function requireLibreOfficeClosed(platform: InstantCitePlatform): Promise<void> {
  if (await isLibreOfficeRunning(platform)) {
    throw new Error("LibreOffice is open. Save your documents, close LibreOffice completely " +
      "(also its Quickstarter icon near the clock), then try again.");
  }
}

function errorText(err: unknown): string {
  return (err as Error)?.message || String(err);
}

/** Parse a shortcut string like "Ctrl+Shift+I" into LibreOffice accelerator parts. */
export function parseLibreOfficeShortcut(
  shortcut: string,
  platform: InstantCitePlatform = detectPlatform(),
): ParsedShortcut {
  const { keyName, parts } = buildShortcutPieces(shortcut, platform);
  return {
    keyName,
    accelNodeName: parts.join("_"),
  };
}

/** LibreOffice registry path that holds the binding. */
export function buildLibreOfficeAcceleratorItemPath(): string {
  return WRITER_PATH;
}

/** Build the XML item used in registrymodifications.xcu for a shortcut binding. */
export function buildLibreOfficeAcceleratorItemXml(
  shortcut: string,
  command: string = LO_COMMAND,
  platform: InstantCitePlatform = detectPlatform(),
): string {
  return buildItemXml(shortcut, command, platform);
}

/** Update a LibreOffice registrymodifications.xcu string in memory. */
export function rewriteLibreOfficeRegistryXml(
  xml: string,
  shortcut: string,
  command: string = LO_COMMAND,
  mode: "install" | "uninstall" = "install",
  platform: InstantCitePlatform = detectPlatform(),
): RegistryRewriteResult {
  return rewriteRegistryXml(xml, shortcut, command, mode, platform);
}

/** Get the command URL used by InstantCite's LibreOffice shortcut. */
export function getLibreOfficeCommand(): string {
  return LO_COMMAND;
}

/** Get the LibreOffice manual setup instructions. */
export function getLibreOfficeManualInstructions(shortcut = getDefaultLibreOfficeShortcut()): string {
  return `Manual installation:

1. Open LibreOffice Writer
2. Go to Tools → Customize → Keyboard
3. At the top right, choose Writer (a LibreOffice-wide shortcut loses to Writer's own)
4. Search for the Zotero Add/Edit Citation command
5. Select ${shortcut} in the shortcut list, then click Assign (Modify in older versions)

Command:
${LO_COMMAND}`;
}

/** Install the LibreOffice keyboard shortcut. */
export async function installLibreOfficeShortcut(shortcut = getPref<string>("libreOfficeShortcut") || getDefaultLibreOfficeShortcut()): Promise<{
  success: boolean;
  message: string;
  showManual?: boolean;
}> {
  const platform = detectPlatform();
  if (platform === "unsupported") {
    return { success: false, message: "LibreOffice shortcut installation is not supported on this operating system.", showManual: true };
  }

  try {
    parseLibreOfficeShortcut(shortcut, platform);
    await requireLibreOfficeClosed(platform);

    const profileCandidates = getRuntimeProfileCandidates(platform);
    const profile = await readFirstProfile(profileCandidates);
    if (!profile) {
      return {
        success: false,
        message: "Could not find a LibreOffice profile. Open LibreOffice once, close it and try again. Searched:\n" + profileCandidates.join("\n"),
        showManual: true,
      };
    }

    const result = rewriteLibreOfficeRegistryXml(profile.contents, shortcut, LO_COMMAND, "install", platform);
    if (result.conflict) {
      return { success: false, message: "Installation failed: " + result.conflict, showManual: true };
    }
    if (result.changed) {
      await writeProfileFile(profile.path, result.xml);
    }
    setPref("libreOfficeShortcut", shortcut);

    return {
      success: true,
      message: result.changed
        ? "Keyboard shortcut " + shortcut + " installed in LibreOffice Writer!\n\n" +
          "It works the next time you open Writer. If nothing happens there, install Zotero's " +
          "LibreOffice add-in from Zotero Settings → Cite → Word Processors."
        : "LibreOffice shortcut " + shortcut + " is already installed.",
    };
  } catch (err) {
    return { success: false, message: "Installation failed: " + errorText(err), showManual: true };
  }
}

/** Remove the LibreOffice keyboard shortcut. */
export async function uninstallLibreOfficeShortcut(): Promise<{
  success: boolean;
  message: string;
}> {
  const platform = detectPlatform();
  if (platform === "unsupported") {
    return { success: false, message: "LibreOffice shortcut removal is not supported on this operating system." };
  }

  try {
    await requireLibreOfficeClosed(platform);

    const profile = await readFirstProfile(getRuntimeProfileCandidates(platform));
    if (!profile) {
      return { success: true, message: "No LibreOffice profile was found, so there was nothing to remove." };
    }

    const result = rewriteLibreOfficeRegistryXml(profile.contents, "", LO_COMMAND, "uninstall", platform);
    if (!result.changed) {
      return { success: true, message: "No InstantCite shortcut was found in LibreOffice." };
    }
    await writeProfileFile(profile.path, result.xml);
    return { success: true, message: "LibreOffice shortcut removed successfully." };
  } catch (err) {
    return { success: false, message: "Removal failed: " + errorText(err) };
  }
}
