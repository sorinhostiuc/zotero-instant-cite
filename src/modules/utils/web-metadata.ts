/**
 * What a reference to an ordinary web page needs, read from what the page
 * declares and shows: who is responsible for it, its title without the name
 * of the site, the site, and the day it was published or last revised.
 * Nothing is made up: what the page does not say stays empty.
 */

export type Creator = Record<string, string>;

/** Letters and digits only, without accents and case */
export const plain = (text: string | null | undefined): string =>
  String(text ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const tidy = (text: string | null | undefined): string => String(text ?? "").replace(/\s+/g, " ").trim();

// ---------------------------------------------------------------------------
// Names of sites and organisations

const PUBLIC_LABELS = new Set(["www", "com", "co", "org", "net", "gov", "edu", "ac", "int", "info", "eu", "europa"]);

/** The labels of a host name that can stand for its owner: "edpb" of www.edpb.europa.eu */
function ownerLabels(host: string): string[] {
  return host.toLowerCase().split(".").slice(0, -1).flatMap(l => [l, ...(l.includes("-") ? l.split("-") : [])]).map(plain).filter(l => l.length >= 2 && !PUBLIC_LABELS.has(l));
}

const LINKING = /^(?:of|the|for|and|de|din|al|ale|a|si|și|pentru|la|des|du|et|der|und)$/i;

/** Is this the name behind the address? "World Medical Association" and wma.net, "Digi24" and digi24.ro */
export function namesHost(name: string, host: string): boolean {
  const words = tidy(name).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!words.length) return false;
  const initials = plain(words.map(w => w[0]).join(""));
  const main = plain(words.filter(w => !LINKING.test(w)).map(w => w[0]).join(""));
  const whole = plain(name);
  return ownerLabels(host).some(label =>
    words.some(w => plain(w) === label) || label === initials || label === main
    || (label.length >= 3 && main.startsWith(label))
    || (label.length >= 4 && whole.includes(label)) || (whole.length >= 4 && label.includes(whole)));
}

/**
 * The name as a whole is the one in the address; sharing a word with it, as
 * "Servicii medicale" does with servicii.ro, proves nothing. Initials count only
 * for an institution: "Ten Ideas Parents Share" is not the name of tips.com.
 */
function bornOut(name: string, host: string): boolean {
  const words = tidy(name).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const main = words.filter(w => !LINKING.test(w));
  const [whole, short] = [plain(name), plain(main.join(""))];
  const [initials, letters] = [words, main].map(list => plain(list.map(w => w[0]).join("")));
  const labels = host.toLowerCase().split(".").slice(0, -1);
  const usable = (label: string) => label.length >= 2 && !PUBLIC_LABELS.has(label);
  if (whole.length > 1 && labels.map(plain).filter(usable).some(label => [whole, whole.replace(/^the/, ""), short].includes(label))) return true;
  // "gmc-uk.org" is of the General Medical Council
  return namesBody(name) && labels.flatMap(label => [plain(label), ...label.split("-").filter(part => part.length >= 3)]).filter(usable)
    .some(label => [initials, letters].includes(label) || (label.length >= 3 && letters.startsWith(label)));
}

/** Romanian names of institutions begin with what they are */
const BODY_FIRST = /^(?:Universit|Minister|Agen[tț]i|Institut|Societ|Asocia[tț]i|Colegiul|Funda[tț]i|Consili|Comisi|Comitet|Departament|Direc[tț]i|Spital|Organiza[tț]i|Guvern|Parlament|Academi|Federa[tț]i|Centrul|Autorit|Primari|Prefectur|Tribunal|Judecatori|Parchet|Curtea|Bibliotec|Muze|Lice|Scoala|Camera\s+(?:Deputa|de\s+Comer)|Ordinul\s|Inspectorat|Casa\s+(?:Nationala|de)\s|Uniunea|Sindicat|Patriarhi|Arhiepiscopi|Clinica\s|Policlinica\s)/u;
/** English ones end with it or go on with "of" or "for": "World Health Organization", "Centers for Disease Control" */
const BODY_LAST = /(?:^|\s)(?:University|Ministry|Agency|Institutes?|Society|Association|Colleges?|Foundation|Council|Commission|Committee|Department|Hospitals?|Organi[sz]ation|Nations|Government|Parliament|Academy|Academies|Federation|Centers?|Centres?|Authority|Court|Board|Bank|Fund|Office|Service|Library|Museum|School|Union|Bureau|Clinic|S\.?R\.?L\.?|S\.A\.|Ltd\.?|Inc\.?|GmbH)(?:$|\s+(?:of|for|on)\s)/u;
/** How headlines and slogans begin */
const SLOGAN = /^(?:find|best|top|your|our|my|why|how|what|when|where|which|who|every|a|an|all|about|choose|visit|book|get|cum|ce|cine|cel|cea|cei|cele|de|un|o|tot|toate|to[tț]i|unde|c[aâ]nd)\s/iu;

/** A title that calls itself an institution: "Spitalul Județean", not "Cum alegi un Spital bun" */
function namesBody(name: string): boolean {
  const text = name === name.toUpperCase() ? name.toLowerCase().replace(/(^|\s)(?!(?:of|for|and|on|the|de|din|al|ale|si|și)\s)\p{L}/gu, c => c.toUpperCase()) : tidy(name);
  if (SLOGAN.test(text)) return false;
  const words = text.replace(/^The\s+/, "").split(" ").filter(w => !LINKING.test(w) && !/^on$/.test(w));
  return BODY_FIRST.test(text.normalize("NFD").replace(/[\u0300-\u036f]/g, ""))
    || (BODY_LAST.test(text) && words.length > 1 && words.every(w => /^[\p{Lu}\d&(]/u.test(w)));
}

/** What the software that runs a site calls it until somebody names it */
const DEFAULT_NAME = /^(?:my (?:word ?press|web ?site|site|blog|joomla!?)(?: (?:web)?site| blog)?|(?:just )?another wordpress site|(?:your )?(?:web ?)?site ?(?:title|name|tagline)|your (?:web ?)?site|(?:new |default )?web ?site|(?:new|default) site|blog|word ?press(?:\.com)?|wix(?:\.com)?|joomla!?|drupal|squarespace|site-ul meu|site nou|titlul site-ului|numele site-ului|company name|localhost|test(?: site)?|portal|home ?page|home|untitled)$/i;

/** "who.int", "nhs.uk", a link: an address says where the page is, not whose it is */
function isAddress(name: string, host: string): boolean {
  return /^https?:/i.test(name) || /^www\./i.test(name)
    || (name === name.toLowerCase() && (plain(name) === plain(host) || /^[\w-]+(?:\.[\w-]+)+$/.test(name)));
}

/** "European Medicines Agency (EMA)" → "European Medicines Agency" */
function withoutAcronym(name: string): string {
  const m = name.match(/^(.{6,}?)\s*\((\p{Lu}[\p{L}\p{N}-]{0,8}\p{Lu})\)$/u);
  return m ? m[1] : name;
}

export function nameOrNothing(value: string | null | undefined, host: string): string {
  let name = withoutAcronym(tidy(value));
  // "The World Medical Association" of wma.net, but "The Guardian"
  const bare = name.replace(/^The\s+(?=\S+\s)/, "");
  const initials = plain(bare.split(/\s+/).filter(w => !LINKING.test(w)).map(w => w[0]).join(""));
  if (bare !== name && ownerLabels(host).includes(initials)) name = bare;
  // Some sites describe themselves where the name should be
  const sentence = (/[.!?]$/.test(name) && name.split(" ").length > 8) || /\s(?:is|are|este|sunt)\s/i.test(name);
  return name.length >= 2 && name.length <= 100 && !sentence && !DEFAULT_NAME.test(name) && !isAddress(name, host) ? name : "";
}

// ---------------------------------------------------------------------------
// Titles

const LAST_PART = /^(.*\S)(?:\s+[-\u2013\u2014:]\s+|\s*[|\u00bb\u2022\u00b7]\s*)(\S.*)$/u;
const DANGLING = /^(?:[-|\u2013\u2014]\s+)+|(?:\s+[-|\u2013\u2014])+$/g;
const HOME = /^(?:home ?page|home|front page|welcome|index|untitled(?: document)?|document|start|portal|acas[aă]|prima pagin[aă]|pagina principal[aă])$/i;

export const isHomeTitle = (title: string) => HOME.test(tidy(title));

/** The parts of a tab title, in order */
export function titleParts(title: string): string[] {
  const parts: string[] = [];
  let rest = tidy(title);
  for (let m; (m = rest.match(LAST_PART));) {
    parts.unshift(tidy(m[2]));
    rest = m[1];
  }
  return [rest, ...parts].filter(Boolean);
}

const GREETING = /^(?:bun venit|bine a[tț]i venit|welcome|bienvenue|willkommen|benvenuti)(?!\p{L})(?:\s+(?:la|pe|to|on|at)(?:\s+(?:(?:the|our|my|this)\s+)?(?:site-?ul|noul\s+site|(?:web ?site|web ?page|page)(?:\s+of)?|pagina)(?:\s+(?:web|oficial[aă]?))*)?(?!\p{L}))?[\s!,:.\u2013-]*/iu;

/** Is this title surely the name of whoever keeps the site? */
export const surelyOwner = (part: string, host: string) => bornOut(part, host);

/** Is this part of a title the name of the site, be it only as "Stanford Encyclopedia of Philosophy" is of stanford.edu? */
export const likelySite = (part: string, host: string) =>
  bornOut(part, host) || (namesHost(part, host) && (namesBody(part) || (properName(part) && !SLOGAN.test(part))));

/** "Stanford Encyclopedia of Philosophy": a long name, every word of it with a capital */
function properName(text: string): boolean {
  const words = tidy(text).split(" ").filter(w => !LINKING.test(w));
  return words.length >= 3 && words.every(w => /^\p{Lu}\p{Ll}/u.test(w));
}

/**
 * The name in the title of a front page. Words do not tell a name from a slogan
 * ("Spitalul tău de încredere"), so the address has to bear out the whole of it,
 * unless the site declares it.
 */
export function nameOfFront(text: string, host: string, declared = false): string {
  const parts = tidy(text).replace(GREETING, "").split(/\s*[|\u00bb\u2022\u00b7]\s*|\s+[-\u2013\u2014:]\s*|[-\u2013\u2014](?=home\b)/i)
    .filter(p => p && !isHomeTitle(p)).map(p => nameOrNothing(p, host)).filter(Boolean);
  return parts.filter(p => bornOut(p, host) || (declared && namesHost(p, host))).sort((a, b) => b.length - a.length)[0]
    ?? (declared && parts.length === 1 && parts[0].length <= 80 ? parts[0] : "");
}

/** The title without the names of the site around it */
export function bareTitle(raw: string, names: string[], host: string, heading = ""): string {
  const known = names.map(plain).filter(n => n.length >= 2);
  const isSite = (part: string) => {
    const p = plain(withoutAcronym(part));
    return !!p && (known.includes(p) || known.includes(p.replace(/^the/, "")) || p === plain(host) || p === plain("www." + host) || ownerLabels(host).includes(p)
      || (p.length >= 3 && known.some(n => n.startsWith(p)) && (/^\p{Lu}+$/u.test(part) || namesHost(part, host))));
  };
  let title = tidy(raw).replace(DANGLING, "");
  const parts = titleParts(title);
  // "Overview | Dementia: assessment | Guidance": sections of the site around the heading
  const sections = title.split(/\s+\|\s+/);
  if (sections.length > 2 && heading && sections.includes(tidy(heading))) return tidy(heading);
  // The front page: the fullest of its names
  if (parts.length > 1 && parts.every(p => isSite(p) || isHomeTitle(p))) {
    return parts.filter(p => !isHomeTitle(p)).sort((a, b) => b.length - a.length)[0] ?? title;
  }
  for (let m; (m = title.match(LAST_PART)) && isSite(m[2]);) {
    title = tidy(m[1]);
  }
  // The site's name glued in front of the heading
  const h1 = tidy(heading);
  if (h1.length >= 3 && title.length > h1.length && title.endsWith(h1)) {
    const before = title.slice(0, -h1.length).split(/\s*[|\u00bb\u2022\u00b7]\s*|\s+[-\u2013\u2014:]\s*|[-\u2013\u2014:]\s*$/).map(tidy).filter(Boolean);
    if (before.length && before.every(isSite)) title = h1;
  }
  return title;
}

// ---------------------------------------------------------------------------
// Dates

const MONTHS: Array<[RegExp, number]> = [
  [/^(?:jan|ian|ene|gen|janv)/, 1], [/^(?:feb|fev)/, 2], [/^(?:mar|mrz|mae?r)/, 3], [/^(?:apr|avr|abr)/, 4],
  [/^(?:may|mai|mag)/, 5], [/^(?:jun|iun|juin|giu)/, 6], [/^(?:jul|iul|juil|lug)/, 7], [/^(?:aug|aou|ago)/, 8],
  [/^(?:sep|set)/, 9], [/^(?:oct|okt|ott|out)/, 10], [/^(?:nov|noi)/, 11], [/^(?:dec|dez|dic)/, 12],
];

function month(word: string): number {
  const w = plain(word);
  return MONTHS.find(([re]) => re.test(w))?.[1] ?? 0;
}

/** "YYYY-MM-DD", or as much of it as the text gives; "" when it holds no date a page could have */
export function isoDate(text: string | null | undefined, now = new Date()): string {
  const t = tidy(text);
  let y = 0, m = 0, d = 0;
  let found = t.match(/(?<!\d)(\d{4})[-/.](\d{1,2})(?:[-/.](\d{1,2}))?(?!\d)/);
  if (found) [y, m, d] = [+found[1], +found[2], +(found[3] ?? 0)];
  else if ((found = t.match(/^(\d{4})(\d\d)(\d\d)(?:\d{6})?$/))) [y, m, d] = [+found[1], +found[2], +found[3]];
  else if ((found = t.match(/(?<!\d)(\d{1,2})(?:st|nd|rd|th)?\.?\s+(?:de\s+)?(\p{L}{3,12})\.?,?\s+(?:de\s+)?(\d{4})(?!\d)/u)) && month(found[2])) {
    [d, m, y] = [+found[1], month(found[2]), +found[3]];
  } else if ((found = t.match(/(\p{L}{3,12})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?!\d)/u)) && month(found[1])) {
    [m, d, y] = [month(found[1]), +found[2], +found[3]];
  } else if ((found = t.match(/(?<!\d)(\d{1,2})([./-])(\d{1,2})\2(\d{4})(?!\d)/))) {
    const [a, b] = [+found[1], +found[3]];
    y = +found[4];
    // 03/04/2026 is two different days on two sides of the ocean
    if (found[2] === "." || a > 12 || a === b) [d, m] = [a, b];
    else if (b > 12) [m, d] = [a, b];
  } else if ((found = t.match(/(\p{L}{3,12})\.?\s+(\d{4})(?!\d)/u)) && month(found[1])) [m, y] = [month(found[1]), +found[2]];
  else if ((found = t.match(/^(\d{4})$/))) y = +found[1];
  // No page is older than the web; 1970 and year 1 are empty fields
  if (y < 1990) return "";
  if (m < 1 || m > 12) m = d = 0;
  if (d < 1 || d > new Date(Date.UTC(y, m, 0)).getUTCDate()) d = 0;
  const iso = [String(y), m && String(m).padStart(2, "0"), d && String(d).padStart(2, "0")].filter(Boolean).join("-");
  // A day ahead is another time zone; more is an event or a deadline
  const limit = new Date(now.getTime() + 864e5).toISOString().slice(0, iso.length);
  return iso > limit ? "" : iso;
}

const WRITTEN_DAY = /(?<!\d)\d{1,2}(?:st|nd|rd|th)?\.?\s+(?:de\s+)?\p{L}{3,12}\.?,?\s+(?:de\s+)?\d{4}(?!\d)|\p{L}{3,12}\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}(?!\d)|(?<!\d)\d{1,2}([./-])\d{1,2}\1\d{4}(?!\d)|(?<!\d)\d{4}-\d\d-\d\d(?!\d)/gu;
/** The same, to take a day out of a line */
export const WRITTEN_DAY_IN = /(?<!\d)\d{1,2}(?:st|nd|rd|th)?\.?\s+(?:de\s+)?\p{L}{3,12}\.?,?\s+(?:de\s+)?\d{4}(?!\d)|\p{L}{3,12}\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}(?!\d)|(?<!\d)\d{1,2}[./-]\d{1,2}[./-]\d{4}(?!\d)|(?<!\d)\d{4}-\d\d-\d\d(?!\d)/u;

/** Every full day a text shows its reader */
export const daysIn = (text: string | null | undefined) =>
  new Set([...tidy(text).matchAll(WRITTEN_DAY)].map(m => isoDate(m[0])).filter(d => d.length === 10));

/**
 * The day of a declared moment as the page shows it: midnight of 7 April in
 * London is declared as 23:00 of 6 April UTC.
 */
export function dayShown(declared: string | null | undefined, shown: Set<string>): string {
  const day = isoDate(declared);
  const hour = tidy(declared).match(/^\d{4}-\d\d-\d\d[T ](\d\d):\d\d(?::\d\d(?:\.\d+)?)?\s*(?:Z|UTC|GMT|[+-]00:?00)?$/i)?.[1];
  if (!hour || day.length < 10 || shown.has(day)) return day;
  const step = +hour >= 20 ? 1 : +hour <= 11 ? -1 : 0;
  const other = new Date(Date.parse(day) + step * 864e5).toISOString().slice(0, 10);
  return step && shown.has(other) ? other : day;
}

// ---------------------------------------------------------------------------
// Authors

/** Words found in names of institutions and departments, not of people */
const INSTITUTION = /(?<!\p{L})(?:universit\p{L}*|minister(?:ul|ium)?|minist[eè]re|ministry|agen[tț]i[ae]\p{L}*|agency|institut\p{L}*|societ(?:atea?|y|[aà])|asocia[tț]i\p{L}*|association|colegiul|college|funda[tț]i\p{L}*|foundation|consiliul|council|comisi[ae]\p{L}*|commission|committee|comitetul|departament\p{L}*|department|direc[tț]ia|office|service|spital\p{L}*|hospital|clinic|organi[sz]a[tț]i\p{L}*|staff|team|echipa|redac[tț]i\p{L}*|contributors|nations|website|guvernul|government|parlament\p{L}*|parliament|academi[ae]|academy|federa[tț]i\p{L}*|centers?|centre|centrul|autoritatea|authority|initiative|newsroom|S\.?R\.?L|Ltd|Inc|GmbH)(?!\p{L})|\s(?:of|for|and|the|pentru)\s/iu;
/** A byline that names nobody: the publisher is the author then */
const NOBODY = /^(?:(?:the |echipa )?(?:redac[tț]i[ae](?:i)?|editorial(?: (?:team|staff|board))?|editors?|staff(?: writers?)?|admin\d*|administrator|web ?master|anonym(?:ous)?|unknown|guest|user|author|autor|redaktion|super ?admin|root))$/i;
const DUTY = /^(?:(?:\p{L}+ )?(?:editor|reporter|correspondent|journalist|jurnalist[aă]?|redactor)(?:-in-chief|[- ][sș]ef)?|reviewed by|written by)$/iu;
const DOMAIN = /(?<![\p{L}\d])[\w-]+\.(?:com|org|net|ro|md|eu|info|biz|io|co|uk|de|fr)(?![\p{L}\d])|@/iu;

const DEGREE = "(?:M\\.?D|Ph\\.?\\s?D|D\\.?Phil|Dr\\.?P\\.?H|M\\.?P\\.?H|M\\.?Sc|B\\.?Sc|MBBS|MB\\s?BS|MBChB|Pharm\\.?D|Ed\\.?D|Psy\\.?D|R\\.?N|FRCP|FRCS|FACP|FACS)\\.?";
/** After a full name also those that can be initials: "Brown, MA" is M. A. Brown */
const AFTER_COMMA = new RegExp(`(?<=[^\\s,;|]\\s+[^\\s,;|]+)(?<!(?:^|[\\s;|])(?:and|[sș]i|&)\\s+[^\\s,;|]+)\\s*,\\s*(?:${DEGREE}|D\\.?O\\.?|M\\.?A\\.?|B\\.?A\\.?|M\\.?S\\.?|B\\.?S\\.?|J\\.?D\\.?|LL\\.?[MBD]\\.?|MBA|DDS|DMD|DVM|CNM|NP|PA(?:-C)?|FNP|RD|Esq\\.?|Jr\\.?)(?=\\s*(?:[,;|&]|$|and\\s|[sș]i\\s))`, "gu");
const AT_END = new RegExp(`(?<=\\p{L}{2,}\\.?)\\s+${DEGREE}(?=\\s*(?:[,;|&]|$|and\\s|[sș]i\\s))`, "gu");
const BEFORE = /^(?:(?:(?:prof|dr)\.?|(?:conf|lect|asist|univ|ing|av|psih|habil|mr|mrs|ms|[sș]ef\s+lucr)\.)\s+)+(?=\p{L}{2})/iu;

const PARTICLE = /^(?:de|del|della|di|da|do|dos|du|la|le|van|von|der|den|ten|ter|el|al|bin|ibn|san|st\.?)\s/i;
/** Written with small letters, so that no initials can be meant */
const SURE_DEGREE = /^(?:Ph\.?\s?D|D\.?Phil|Dr\.?PH|M\.?Sc|B\.?Sc|MBChB|Pharm\.?D|Ed\.?D|Psy\.?D)\.?$/;
const ANY_DEGREE = new RegExp(`^${DEGREE}$`, "u");

/**
 * Names of scholarly tags, "Last, First". "Jane Roe, PhD" is a whole name with
 * a degree; "García Márquez, MD" can be initials, unless the other tags of the
 * page show that it writes names the first way.
 */
export function namesOfTags(tags: string[]): Creator[] {
  const halves = tags.map(tag => tidy(tag).split(/\s*,\s*/));
  const whole = (first: string) => /\s/.test(first) && !PARTICLE.test(first);
  const degrees = halves.some(h => whole(h[0]) && (h.length === 1 || h.slice(1).some(d => SURE_DEGREE.test(d))));
  return halves.map((h): Creator => {
    while (h.length > 2 && ANY_DEGREE.test(h[h.length - 1])) h.pop();
    const [first, rest = ""] = h;
    const isDegree = h.length === 2 && whole(first) && (SURE_DEGREE.test(rest) || (degrees && ANY_DEGREE.test(rest)));
    if (h.length > 1 && !isDegree) return { lastName: first, firstName: h.slice(1).join(", "), creatorType: "author" };
    const words = withoutDegrees(first).split(" ");
    return words.length === 1 ? { name: words[0], creatorType: "author" } : { lastName: words.pop()!, firstName: words.join(" "), creatorType: "author" };
  });
}

/** "Dr. John Smith, MD, PhD" \u2192 "John Smith"; "Smith, John" stays */
export function withoutDegrees(names: string): string {
  let out = tidy(names);
  for (let before = ""; before !== out;) out = (before = out).replace(AFTER_COMMA, "");
  return out.replace(AT_END, "").replace(BEFORE, "");
}

const nameOf = (c: Creator) => tidy(c.name ?? [c.firstName, c.lastName].filter(Boolean).join(" "));

function withoutMark({ declared: _, ...creator }: Creator): Creator {
  return creator;
}

/** "Marius PETER" \u2192 "Peter"; "DNA", "II" and names all in capitals stay */
function fromCapitals(last: string, first: string): string {
  if (!last || last.length < 4 || last !== last.toUpperCase() || !/\p{Ll}/u.test(first ?? "")) return last;
  return last.toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (_, before, letter) => before + letter.toUpperCase());
}

/**
 * People with first and last names, institutions whole. Account names, job
 * titles and whoever built the site are no authors.
 */
export function cleanCreators(creators: Creator[], names: string[]): Creator[] {
  const known = names.map(plain).filter(Boolean);
  const out: Creator[] = [];
  for (const creator of creators ?? []) {
    const name = nameOf(creator);
    const own = known.includes(plain(name));
    if (!name || DUTY.test(name)) continue;
    if (!own && (DOMAIN.test(name) || /^https?:/i.test(name))) continue;
    // One word in small letters or with digits is an account
    if (!own && !/\s/.test(name) && (name === name.toLowerCase() || /\d/.test(name))) continue;
    const type = creator.creatorType || "author";
    // A personal site bears the name of its author
    const person = creator.declared === "person" && !!creator.lastName && !INSTITUTION.test(name);
    const institution = (own && !person) || INSTITUTION.test(name) || !/\s/.test(name) || (!person && known.some(k => k.length >= 3 && plain(name).startsWith(k)));
    out.push(institution || /[()]/.test(name) ? { name: withoutAcronym(name.replace(/\((\p{L}+)\)$/u, (_, a) => `(${a.toUpperCase()})`)), creatorType: type } : withoutMark({ ...creator, lastName: fromCapitals(creator.lastName, creator.firstName) }));
  }
  return out.filter(c => !NOBODY.test(nameOf(c)));
}

/** A name written only in capitals or without its diacritics, as the page writes it elsewhere */
export function recase(name: string, texts: string[]): string {
  if (name.length < 12) return name;
  const capitals = name === name.toUpperCase();
  const accents = (s: string) => s.normalize("NFD").match(/[\u0300-\u036f]/g)?.length ?? 0;
  return texts.flatMap(t => [tidy(t), ...titleParts(t)]).find(t => plain(t) === plain(name)
    && t !== t.toUpperCase() && (capitals || accents(t) > accents(name))) ?? name;
}

/** The letters of one in the other, from the first on, with few left out: NICE in NIHCE */
function inOrder(short: string, long: string): boolean {
  let at = 0;
  for (const letter of long) if (letter === short[at]) at++;
  return at === short.length && long[0] === short[0] && long.length - short.length <= 2;
}

/** "GMC" and "General Medical Council" */
export function spellsOut(acronym: string, name: string): boolean {
  const initials = (words: string[]) => plain(words.map(w => w[0]).join(""));
  const words = tidy(name).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return /^\p{Lu}[\p{L}\d]{1,7}$/u.test(acronym) && /\p{Lu}.*\p{Lu}/u.test(acronym) && words.length > 1
    && [words, words.filter(w => !LINKING.test(w))].some(w => inOrder(plain(acronym), initials(w)));
}
