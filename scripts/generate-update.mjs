import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

// The last version that runs on Zotero 7 and 8, as it was published. Zotero takes the newest entry whose range
// includes it, so older Zotero stays here and Zotero 9 or later gets the new version. Its range must stay the one in
// the published package: Zotero applies a narrower one to installed copies, which turned 0.6.25 off on Zotero 9 and
// 11 until the new version arrived. Never remove these releases.
const LAST_FOR_OLDER_ZOTERO = {
  "instantcite@sorin.hostiuc": {
    version: "0.6.25",
    update_link: "https://github.com/sorinhostiuc/zotero-instant-cite/releases/download/v0.6.25/zotero-instant-cite-0.6.25.xpi",
    update_hash: "sha256:cc2540cccf7d54879b92729a2b278c245d61492a9fc0d85303ac5e1819432564",
  },
  "instantcite-wordcraft@sorin.hostiuc": {
    version: "0.2.11",
    update_link: "https://github.com/sorinhostiuc/zotero-instant-cite-wordcraft/releases/download/v0.2.11/zotero-instant-cite-for-word-craft.xpi",
    update_hash: "sha512:173bfafe749cd5b85662ad27e7559be95bbbc2044368820560ff7180c7f508319661be5a5a92666a41f7f672b5957d42da3df75e03f098daea0e0fb6b1b3420c",
  },
};
const PUBLISHED_RANGE = { strict_min_version: "6.999", strict_max_version: "11.*" };

const xpi = process.argv[2];
if (!xpi) throw new Error("Usage: node scripts/generate-update.mjs <xpi>");

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const { id, strict_min_version, strict_max_version } = JSON.parse(readFileSync("addon/manifest.json", "utf8")).applications.zotero;
const older = LAST_FOR_OLDER_ZOTERO[id];
if (!older) throw new Error(`No published version is known for ${id}`);
if (pkg.version === older.version) throw new Error(`${pkg.version} is the version kept for older Zotero: raise the version first`);

const repository = process.env.GITHUB_REPOSITORY || pkg.repository.url.match(/github\.com\/(.+?)(\.git)?$/)[1];
const tag = process.env.GITHUB_REF_NAME || `v${pkg.version}`;
const entry = (release, range) => ({ ...release, applications: { zotero: range } });

const updates = [
  entry(older, PUBLISHED_RANGE),
  entry({
    version: pkg.version,
    update_link: `https://github.com/${repository}/releases/download/${tag}/${basename(xpi)}`,
    update_hash: `sha256:${createHash("sha256").update(readFileSync(xpi)).digest("hex")}`,
  }, { strict_min_version, strict_max_version }),   // as in the package: with a wider range Zotero 7 would install it and turn it off
];

writeFileSync("update.json", `${JSON.stringify({ addons: { [id]: { updates } } }, null, 2)}\n`);
