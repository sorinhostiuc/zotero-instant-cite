// @vitest-environment node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = resolve("scripts/generate-update.mjs");
const manifest = JSON.parse(readFileSync("addon/manifest.json", "utf8"));
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const { id, strict_min_version, strict_max_version } = manifest.applications.zotero;
let dir = "";
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function generate(version: string, addonId = id) {
  dir = mkdtempSync(join(tmpdir(), "ic-update-"));
  mkdirSync(join(dir, "addon"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...pkg, version }));
  writeFileSync(join(dir, "addon/manifest.json"), JSON.stringify({ applications: { zotero: { ...manifest.applications.zotero, id: addonId } } }));
  writeFileSync(join(dir, "new.xpi"), "package");
  const { GITHUB_REPOSITORY, GITHUB_REF_NAME, ...env } = process.env;
  execFileSync(process.execPath, [SCRIPT, "new.xpi"], { cwd: dir, env, stdio: "pipe" });
  return JSON.parse(readFileSync(join(dir, "update.json"), "utf8")).addons[addonId].updates;
}

describe("update.json", () => {
  it("runs from Zotero 9, betas included, to 11", () => {
    expect({ strict_min_version, strict_max_version }).toEqual({ strict_min_version: "8.999", strict_max_version: "11.*" });
  });

  // The same script serves both editions
  it.each([
    ["instantcite@sorin.hostiuc", "0.6.25", "zotero-instant-cite/releases/download/v0.6.25/zotero-instant-cite-0.6.25.xpi"],
    ["instantcite-wordcraft@sorin.hostiuc", "0.2.11", "zotero-instant-cite-wordcraft/releases/download/v0.2.11/zotero-instant-cite-for-word-craft.xpi"],
  ])("offers the published version to older Zotero and the new one from Zotero 9 (%s)", (addonId, version, link) => {
    const [older, newer] = generate("99.0.0", addonId);
    expect(older).toMatchObject({
      version, update_link: `https://github.com/sorinhostiuc/${link}`,
      applications: { zotero: { strict_min_version: "6.999", strict_max_version: "11.*" } },
    });
    expect(newer).toEqual({
      version: "99.0.0",
      update_link: `${pkg.repository.url.replace(/\.git$/, "")}/releases/download/v99.0.0/new.xpi`,
      update_hash: `sha256:${createHash("sha256").update("package").digest("hex")}`,
      applications: { zotero: { strict_min_version, strict_max_version } },
    });
  });

  it("refuses the version it keeps for older Zotero, and an unknown add-on", () => {
    expect(() => generate("0.6.25", "instantcite@sorin.hostiuc")).toThrow(/raise the version/);
    expect(() => generate("99.0.0", "other@example.org")).toThrow(/No published version/);
  });
});
