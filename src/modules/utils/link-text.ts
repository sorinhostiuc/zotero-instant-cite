/** Web links as people paste them: bare, in brackets, or with "Available at" and the day of access. */

export const LINK = /(?:https?:\/\/|www\.)[^\s"<>\u00ab\u00bb\u201c\u201d]+/gi;

/** What bibliographies write around a link */
export const ACCESS = /(?<!\p{L})(?:available\s+(?:at|from|online)|accessed|retrieved|cited|last\s+(?:accessed|visited)|disponibil\p{L}*|accesat\p{L}*|consultat\p{L}*|data\s+acces\p{L}*|preluat\p{L}*)(?!\p{L})/iu;
const LABELS = /(?<!\p{L})(?:available|online|at|from|accessed|retrieved|last|visited|cited|on|the|link(?:ul)?|url|web|source|see|sursa|vezi|disponibil\p{L}*|accesat\p{L}*|consultat\p{L}*|preluat\p{L}*|data|acces\p{L}*|la|pe|de|din|adresa|[i\u00ee]n|(?:jan|feb|mar|apr|ma[iy]|jun|iun|jul|iul|aug|sep|oct|nov|noi|dec|ian)\p{L}*)(?!\p{L})/giu;

/** The link without the punctuation of the sentence it stands in */
export function trimLink(raw: string): string {
  let link = raw;
  for (let before = ""; before !== link;) {
    before = link;
    link = link.replace(/[.,;:!?'\u2019*]+$/, "");
    for (const [open, close] of ["()", "[]", "{}"]) {
      if (link.endsWith(close) && link.split(close).length > link.split(open).length) link = link.slice(0, -1);
    }
  }
  return /^www\./i.test(link) ? "https://" + link : link;
}

/** Nothing but labels, dates and punctuation */
export const onlyLabels = (text: string) =>
  text.replace(LINK, " ").replace(LABELS, " ").replace(/[\d\p{P}\p{S}\p{Cc}\s\u200b\ufeff]+/gu, "") === "";

/** The one link of a text that holds nothing else */
export function linkAlone(text: string): string | undefined {
  const markdown = text.trim().match(/^\[[^\]]*\]\((https?:\/\/[^\s]+)\)$/i)?.[1];
  if (markdown) return trimLink(markdown);
  const links = text.match(LINK) ?? [];
  // A DOI with words around it is taken out as a DOI
  if (links.length === 1 && links[0] !== text.trim() && /^https?:\/\/(?:dx\.)?doi\.org\/10\./i.test(links[0]!)) return undefined;
  return links.length === 1 && onlyLabels(text) ? trimLink(links[0]!) : undefined;
}
