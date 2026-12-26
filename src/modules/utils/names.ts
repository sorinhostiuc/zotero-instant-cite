/** Reading free-form author names. Apart from zotero-bridge so that matching can use it. */

/**
 * Words that name a group. Whole words only: "Courtney", "McCourt" or "Teamer"
 * are people. Derived forms are listed one by one: "Institutescu" and "Hospitalet" are people too.
 */
const GROUP_WORDS = new RegExp("(?<!\\p{L})(?:" + [
  "collaborat(?:ion|ions|ive|ives|or|ors|ing|ory|if)", "laborator(?:y|ies|io|ul|ului)?", "laboratoires?",
  "institut(?:e|es|s|o|et|tet|ul|ului|ion|ions|ional)?", "tribunal(?:s|e|ul|ului)?", "tribunaux",
  "hospital(?:s|es|ul|ului)?", "europe(?:an|ans|ana|ană|ene)", "comisia(?= \\p{L})",
  // Academic and research groups
  "consorti(?:um|a)", "(?:sub)?committees?", "(?:work|sub|inter)?groups?", "groupe", "networks?", "initiatives?", "projects?", "investigators?",
  "working", "organi[sz]ation(?:s|al)?", "societ(?:y|ies)", "associations?", "councils?", "foundations?",
  "cent(?:er|re)s?", "teams?", "universit(?:y|ies)", "colleges?",
  "academ(?:y|ies)", "databases?", "registr(?:y|ies)", "observator(?:y|ies)", "repositor(?:y|ies)",
  "panels?", "surveys?", "forums?", "task forces?",
  // Legal and governmental bodies
  "appeals", "supreme", "districts?", "circuits?", "federal", "state of", "republic",
  "kingdom", "ministr(?:y|ies)", "departments?", "commissions?", "commissione", "(?:inter)?agenc(?:y|ies)", "office of",
  "board of", "authorit(?:y|ies)", "administrations?", "governments?", "parliaments?", "congress",
  "senate", "united states", "united nations",
  // Medical and commercial
  "clinics?", "corporations?", "compan(?:y|ies)", "inc", "ltd", "llc", "gmbh",
].join("|") + ")(?!\\p{L})", "u");

// These are surnames too ("Michel Bureau"): they need a second word that says body.
const SURNAME_WORDS = /(?<!\p{L})(?:courts?|bureau)(?!\p{L})/u;
const BODY_SIGNS = /(?<!\p{L})(?:of|the|for|and|high|national|census|constitutional|criminal|international|county|family|crown|tax|municipal|probate|juvenile|(?:massachusetts|hawaii|queensland|scottish) land|superior|business|bankruptcy|surrogate's|weather|veritas|us|magistrates|arbitration|statistics|labou?r)(?!\p{L})/u;
// "Petrom S.A." is a company; "S.A. Khan" and "Khan, S.A." are people.
const COMPANY_FORM = /^[^,]*\p{L}{2,}\s+s\.\s?(?:a|r\.\s?l)\.$/u;

/** An editor or translator is not one of the authors. */
export const isByline = (a: { creatorType?: string }) => !a.creatorType || a.creatorType === "author";

/** Check if author name looks like a corporate/collaborative group */
export function isCorporateAuthor(name: string): boolean {
  const lower = name.toLowerCase().trim();
  if (GROUP_WORDS.test(lower) || COMPANY_FORM.test(lower)
    || (SURNAME_WORDS.test(lower) && BODY_SIGNS.test(lower))) return true;

  // If name has more than 5 words, likely a group name
  if (name.trim().split(/\s+/).length > 5) return true;

  // Pattern: "X of Y" or "X v. Y" (legal case parties are NOT corporate — handle elsewhere)
  return false;
}

const NAME_SUFFIX = /^(?:jr|sr)\.?$|^(?:ii|iii|iv)$/i;
const TRAILING_SUFFIX = /^(.*\S)\s+((?:jr|sr)\.?|ii|iii|iv)$/i;

/**
 * A suffix travels with the given name ("Martin, Jr."), where citation styles
 * look for it. When the rest does not say which word is the surname, the name
 * stays as the source wrote it.
 */
export function parseAuthorName(name: string): { lastName: string; firstName: string } {
  const trimmed = name.trim();
  if (!trimmed) return { lastName: "", firstName: "" };

  // Format 1: "Last, First" (comma-separated — most databases)
  if (trimmed.includes(",")) {
    const [last, ...rest] = trimmed.split(",");
    const lastName = last.trim();
    const firstName = rest.join(",").trim();
    // "Martin Luther King, Jr."
    if (NAME_SUFFIX.test(firstName) && /\s/.test(lastName)) {
      const natural = parseAuthorName(lastName);
      return { lastName: natural.lastName, firstName: `${natural.firstName}, ${firstName}` };
    }
    // "King Jr., Martin"
    const suffixed = TRAILING_SUFFIX.exec(lastName);
    return suffixed && firstName
      ? { lastName: suffixed[1], firstName: `${firstName}, ${suffixed[2]}` }
      : { lastName, firstName };
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length <= 1) return { lastName: parts[0], firstName: "" };

  const lastPart = parts[parts.length - 1];
  if (NAME_SUFFIX.test(lastPart)) {
    if (parts.length > 2) {
      const core = parseAuthorName(parts.slice(0, -1).join(" "));
      if (core.firstName) return { lastName: core.lastName, firstName: `${core.firstName}, ${lastPart}` };
    } else if (/^(?:jr|sr)\.?$/i.test(lastPart)) {
      return { lastName: trimmed, firstName: "" };
    }
  }

  // Format 2: "LastName INITIALS" (e.g. "Smith JA", "Zhang WL")
  // Last part is all uppercase and short → initials (firstName), rest is lastName
  if (lastPart.length <= 3 && lastPart === lastPart.toUpperCase() && /^[A-Z]+$/.test(lastPart)) {
    return { lastName: parts.slice(0, -1).join(" "), firstName: lastPart };
  }

  // Format 3: "First Last" (natural order — 2 parts)
  // Last part is lastName, rest is firstName
  return { lastName: parts[parts.length - 1], firstName: parts.slice(0, -1).join(" ") };
}
