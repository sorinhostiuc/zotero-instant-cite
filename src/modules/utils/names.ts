/** Reading free-form author names. Apart from zotero-bridge so that matching can use it. */

/** Check if author name looks like a corporate/collaborative group */
export function isCorporateAuthor(name: string, wholeWords = false): boolean {
  const lower = name.toLowerCase();

  // Academic/research group patterns
  const academicTerms = [
    "collaborat", "consortium", "committee", "group", "network",
    "initiative", "project", "investigators", "working",
    "organization", "organisation", "society", "association",
    "council", "foundation", "institute", "center", "centre", "team",
    "university", "college", "academy", "laboratory", "laborator",
    "database", "registry", "observatory", "repository", "panel",
    "survey", "study group", "forum", "task force",
  ];

  // Legal/governmental entity patterns
  const legalTerms = [
    "court", "tribunal", "appeals", "supreme", "district",
    "circuit", "federal", "state of", "republic", "kingdom",
    "ministry", "department", "commission", "agency", "bureau",
    "office of", "board of", "authority", "administration",
    "government", "parliament", "congress", "senate",
    "united states", "united nations", "european",
  ];

  // Medical/corporate patterns
  const orgTerms = [
    "hospital", "clinic", "corporation", "company", "inc.",
    "ltd.", "llc", "gmbh", "s.r.l.", "s.a.",
  ];

  for (const term of [...academicTerms, ...legalTerms, ...orgTerms]) {
    // Comparisons must not read "Betancourt" as a court; "laborator" and "collaborat" are stems.
    const found = wholeWords
      ? new RegExp(`(?<!\\p{L})${term.replace(/\./g, "\\.")}${/(collaborat|laborator)$/.test(term) ? "" : "s?(?!\\p{L})"}`, "u").test(lower)
      : lower.includes(term);
    if (found) return true;
  }

  // If name has more than 5 words, likely a group name
  if (name.trim().split(/\s+/).length > 5) return true;

  // Pattern: "X of Y" or "X v. Y" (legal case parties are NOT corporate — handle elsewhere)
  return false;
}

export function parseAuthorName(name: string): { lastName: string; firstName: string } {
  const trimmed = name.trim();
  if (!trimmed) return { lastName: "", firstName: "" };

  // Format 1: "Last, First" (comma-separated — most databases)
  if (trimmed.includes(",")) {
    const [last, ...rest] = trimmed.split(",");
    return { lastName: last.trim(), firstName: rest.join(",").trim() };
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length <= 1) return { lastName: parts[0], firstName: "" };

  // Format 2: "LastName INITIALS" (e.g. "Smith JA", "Zhang WL")
  // Last part is all uppercase and short → initials (firstName), rest is lastName
  const lastPart = parts[parts.length - 1];
  if (lastPart.length <= 3 && lastPart === lastPart.toUpperCase() && /^[A-Z]+$/.test(lastPart)) {
    return { lastName: parts.slice(0, -1).join(" "), firstName: lastPart };
  }

  // Format 3: "First Last" (natural order — 2 parts)
  // Last part is lastName, rest is firstName
  return { lastName: parts[parts.length - 1], firstName: parts.slice(0, -1).join(" ") };
}
