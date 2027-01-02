/**
 * Every DOI, PMID, PMCID and ISBN in a pasted text. No network: where the end
 * of an identifier is uncertain, the other readings go into `alternatives`.
 */
import type { ExtractedId, Extraction, IdentifierKind } from "../contracts";
import { ACCESS, LINK, linkAlone, onlyLabels, trimLink } from "./link-text";
import { safeDecode, trimDoiTail } from "./doi";
import { normalizeISBN } from "./query-detector";
import { cleanDoiCandidate } from "./url-identifiers";

/** Longer than any DOI in use; bounds the work done on one unbroken string */
const MAX_DOI = 300;

// ---------------------------------------------------------------------------
// The text as read: markup, entities and invisible characters taken out, with
// the place of every character in the original

interface Clean {
  text: string;
  /** Index in the original text of each character of `text` */
  from: number[];
  /** Ranges of `text` that are one hyperlink: its target and its label */
  links: Array<[number, number]>;
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", shy: "",
  lpar: "(", rpar: ")", sol: "/", colon: ":", semi: ";", period: ".", lowbar: "_", num: "#",
};
const BLOCK_TAGS = "p|br|div|li|ul|ol|td|tr|th|table|tbody|thead|h[1-6]|html|body|head|meta|blockquote";
const INLINE_TAGS = "a|span|i|b|em|strong|sup|sub|u|font|cite|wbr|nobr|o:p";
// Known names only: a SICI carries "<1661::AID-SIM968>"
const TAG = new RegExp(`<\\/?(?:${BLOCK_TAGS}|${INLINE_TAGS})(?=[\\s/>])[^<>]{0,2000}>`, "iy");
const BLOCK = new RegExp(`^<\\/?(?:${BLOCK_TAGS})(?=[\\s/>])`, "i");
const ENTITY = /&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/iy;
const INVISIBLE = /[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;

function readText(original: string): Clean {
  const out: string[] = [];
  const from: number[] = [];
  const links: Array<[number, number]> = [];
  let anchor = -1;
  const emit = (s: string, at: number) => {
    for (let k = 0; k < s.length; k++) {
      out.push(s[k]);
      from.push(at);
    }
  };
  const plain = (c: string, at: number) => {
    if (INVISIBLE.test(c)) return;
    // A long dash before a word sets it apart; elsewhere it stands for a hyphen
    if (/[\u2014\u2015]/.test(c) && /^\p{L}{3}/u.test(original.slice(at + 1, at + 4))) c = " ";
    if (/[\u2010-\u2015\u2212]/.test(c)) c = "-";
    else if (c === "\u2044" || c === "\u2215") c = "/";
    else if (c === "\r" || c === "\u2028" || c === "\u2029") c = "\n";
    else if (c !== "\n" && c !== "\t" && /\s/.test(c)) c = " ";
    else if (/[\ufb00-\ufb06\uff01-\uff5e]/.test(c)) c = c.normalize("NFKC");
    emit(c, at);
  };

  for (let i = 0; i < original.length; i++) {
    const c = original[i];
    if (c === "<") {
      TAG.lastIndex = i;
      const tag = TAG.exec(original)?.[0];
      if (tag) {
        if (/^<a\s/i.test(tag)) {
          anchor = out.length;
          const href = tag.match(/\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
          if (href) {
            const target = href[1] ?? href[2] ?? href[3];
            const at = i + tag.indexOf(target);
            emit(" ", i);
            for (let k = 0; k < target.length; k++) {
              ENTITY.lastIndex = k;
              const e = target[k] === "&" ? ENTITY.exec(target) : null;
              if (e) {
                emit(decodeEntity(e[1]) ?? e[0], at + k);
                k += e[0].length - 1;
              } else plain(target[k], at + k);
            }
            emit(" ", i);
          }
        } else if (/^<\/a[\s>]/i.test(tag) && anchor >= 0) {
          links.push([anchor, out.length]);
          anchor = -1;
        } else if (/^<(?:meta|span)\s/i.test(tag) && /10\.\d{4,9}(?:\/|%2F)|pmid|isbn/i.test(tag)) {
          // <meta name="citation_doi" content="..."> and the title of a COinS
          const held = tag.match(/\s(?:content|title)\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
          const value = (held?.[1] ?? held?.[2] ?? "").replace(/&([a-z]+|#\w+);/gi, (e, name) => decodeEntity(name) ?? e);
          const label = /citation_pmid/i.test(tag) ? "PMID: " : /citation_isbn/i.test(tag) ? "ISBN: " : "";
          const lines = /\bZ3988\b/.test(tag)
            ? value.split("&").map(v => safeDecode(v).replace(/^rft\.isbn=/, "ISBN ").replace(/^rft_id=info:pmid\//, "PMID ")) : [label + value];
          for (const line of lines) emit("\n" + line + "\n", i);
        } else if (BLOCK.test(tag)) {
          emit(/^<\/?t[dh]/i.test(tag) ? "\t" : "\n", i);
        }
        i += tag.length - 1;
        continue;
      }
    }
    if (c === "&") {
      ENTITY.lastIndex = i;
      const e = ENTITY.exec(original);
      const decoded = e && decodeEntity(e[1]);
      if (e && decoded !== undefined && decoded !== null) {
        for (const d of decoded) plain(d, i);
        i += e[0].length - 1;
        continue;
      }
    }
    // A soft hyphen at the end of a line joins the two halves
    if (c === "\u00ad") {
      while (original[i + 1] === "\r" || original[i + 1] === "\n") i++;
      continue;
    }
    // Markdown escapes: "10.1007/978\_3"
    if (c === "\\" && /[_()[\]<>#*.\-]/.test(original[i + 1] ?? "")) continue;
    if (c === "\r" && original[i + 1] === "\n") continue;
    plain(c, i);
  }

  const text = out.join("");
  const markdown = /\[[^\][\n]{0,500}\]\((?:[^()\s]|\([^()\s]{0,100}\)){0,500}\)/g;
  for (let m; (m = markdown.exec(text));) links.push([m.index, m.index + m[0].length]);
  return { text, from, links };
}

function decodeEntity(name: string): string | undefined {
  if (name[0] !== "#") return ENTITIES[name.toLowerCase()];
  const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : undefined;
}

// ---------------------------------------------------------------------------
// DOI

interface Found {
  kind: IdentifierKind;
  value: string;
  /** In the clean text */
  start: number;
  end: number;
  alternatives?: string[];
}

const DOI_START = /10\.\d{4,9}(?:\.\d{1,6})*(?:\/|%(?:25)?2F)/gi;
/** Quotes, table rules, the ellipsis, ideographic punctuation and emoji are in no DOI */
const STOP = /[\s"`|\u00ab\u00bb\u2018\u2019\u201c-\u201e\u2026\u2500-\u257f\u3001\u3002\ufffd\ud800-\udfff\u2600-\u27bf]|~~/;
/** Where another identifier or link is glued to the end of a DOI */
const GLUED = /(?:https?:|doi\s*:|(?:dx\.)?doi\.org\/|[.,;]?(?:PMID|PMCID|ISBN)\b|[,;+&]?(?<!\/)10\.\d{4,9}\/|[,;+](?=doi\b|https?:|10\.\d{4,9}\/))/i;

interface Token { text: string; start: number; end: number }

/** The run of characters that may belong to a DOI */
function tokenAt(text: string, start: number): Token {
  let end = start;
  while (end < text.length && end - start < MAX_DOI) {
    const c = text[end];
    if (STOP.test(c === "~" ? text.slice(end, end + 2) : c) || (c === "<" && /[/a-z!]/i.test(text[end + 1] ?? ""))) break;
    end++;
  }
  return { text: text.slice(start, end), start, end };
}

/** A new reference, a list number or a label: never the rest of a broken DOI */
const NOT_A_TAIL = /^(?:\[|\(?\d{1,3}[.)]$|[-*\u2022]$|https?:|www\.|doi\b|10\.\d{4,9}\/|pmid|pmcid|isbn|\d{1,2}[./]\d{1,2}[./](?:19|20)\d\d(?!\d))/i;

interface Broken {
  /** The token that follows the break */
  next: Token;
  /** The joined reading is the likelier one */
  likely: boolean;
}

/** Does the DOI that stops at `token.end` go on after a space or a new line? */
function continuation(text: string, token: Token): Broken | undefined {
  const gap = /[ \t]*\n?[ \t]*/y;
  gap.lastIndex = token.end;
  const space = gap.exec(text)![0];
  if (!space) return;
  const next = tokenAt(text, token.end + space.length);
  if (!next.text || NOT_A_TAIL.test(next.text)) return;
  const tail = next.text.replace(/[.,;)\]]+$/, "");
  const newline = space.includes("\n");
  const joined = { next, likely: true };
  // "10.1/vol-2_ (2020)", and a SICI broken before "<1661::AID-SIM968>"
  if (!newline && /^\((?:19|20)\d\d\)?/.test(next.text)) return;
  if (newline && /^<\d+:/.test(next.text)) return joined;

  // A DOI cannot end here
  if (/\/$/.test(token.text)) return newline || /[\d.]/.test(tail) ? joined : undefined;
  if (/[-_(<:]$/.test(token.text) || unclosed(token.text)) {
    return newline || (/\d/.test(tail) && /[-_]$/.test(token.text)) ? joined : undefined;
  }
  if (!newline || !tail) return;
  if (/^[./\-_]/.test(next.text) && /\d/.test(tail)) return joined;
  // Words, page ranges and years are not the rest of a DOI
  if (!/\d/.test(tail) || /\p{Lu}\p{Ll}|:/u.test(tail)) return;
  const dotted = /^\d+(?:[.\-]\d+)*[.\-]\d+(?:[.\-]\d+)*$/.test(tail) && /\./.test(tail);
  return { next, likely: dotted };
}

function count(text: string, c: string): number {
  return text.split(c).length - 1;
}

const unclosed = (s: string) => count(s, "(") > count(s, ")") || count(s, "<") > count(s, ">");

/** The first closing bracket that the DOI did not open */
function unopened(doi: string): number {
  const depth: Record<string, number> = { ")": 0, "]": 0, "}": 0, ">": 0 };
  const open: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };
  for (let i = 0; i < doi.length; i++) {
    const c = doi[i];
    if (open[c]) depth[open[c]]++;
    else if (c in depth && depth[c]-- === 0) return i;
  }
  return -1;
}

interface Context {
  /** After "doi:" or doi.org */
  labelled: boolean;
  /** Part of a link that is not the DOI resolver: views, queries and fragments follow */
  page: boolean;
  url: boolean;
  biorxiv: boolean;
  /** A bracket was opened before the DOI on its line, so a closer is not part of it */
  wrapped: boolean;
  /** "_10.1/x_" and "**10.1/x**" */
  emphasis: string;
  /** Straight after a separator: a table saved as text */
  column: boolean;
}

function contextOf(text: string, start: number): Context {
  const before = text.slice(Math.max(0, start - 300), start);
  const chunk = before.match(/[^\s"()[\]<>]*$/)![0];
  const resolver = /(?:doi\.org|doi-org\.[\w.\-]+)(?:\/|%2F)$/i.test(chunk);
  const url = /:\/\/|%3A%2F|www\.|[a-z]\.[a-z]{2,}\//i.test(chunk) || resolver;
  const line = before.slice(before.lastIndexOf("\n") + 1);
  return {
    wrapped: unclosed(line) || count(line, "[") > count(line, "]"),
    labelled: resolver || /doi\s*[:=]?\s*[<([]?\s*$/i.test(before),
    url,
    page: url && !resolver,
    biorxiv: /(?:bio|med)rxiv\.org/i.test(chunk),
    column: /[^\s,;][,;]$/.test(before) || /^[,;]$/.test(line),
    emphasis: before.match(/(\*+|_+)$/)?.[1][0] ?? "",
  };
}

/** Read one token as a DOI: the likeliest value and the other readings */
function readDoiToken(token: string, ctx: Context): { value: string; alternatives: string[]; length: number } | null {
  const others: string[] = [];
  let length = token.length;
  // Another identifier glued on ends this one
  const slash = token.search(/\/|%(?:25)?2F/i);
  const glued = token.slice(slash + 1).search(GLUED);
  if (glued > 0) {
    length = slash + 1 + glued;
    // "10.1/abc10.5/def" may, rarely, be one DOI
    if (/^10\./.test(token.slice(length))) others.push(trimDoiTail(token));
  }
  let doi = token.slice(0, length);
  doi = doi.replace(/%25(?=[0-9a-f]{2})/gi, "%");
  const malformed = doi.search(/%(?![0-9a-f]{2})/i);
  if (malformed > 0) {
    others.push(doi);
    doi = doi.slice(0, malformed);
  }
  if (/%[0-9a-f]{2}/i.test(doi)) doi = safeDecode(doi).replace(new RegExp(INVISIBLE.source, "g"), "").split(/\s/)[0];
  if (ctx.url) doi = doi.split(/[?&](?=[\w.\-]*=)/)[0];
  if (ctx.page) {
    const bare = doi.split("?")[0].split("#")[0];
    if (bare !== doi && !/;2-#/.test(doi)) {
      others.push(doi);
      doi = bare;
    }
  } else if (/#(?:[a-z][\w\-]*=|sec|page|ref|fig|tab|abstract)/i.test(doi)) {
    others.push(doi);
    doi = doi.slice(0, doi.indexOf("#"));
  }

  const closer = unopened(doi);
  if (closer >= 0) {
    // A wrapper closes here; only a tail of punctuation makes it a possible part
    if (!ctx.wrapped && /^[)\]}>.,;:]*$/.test(doi.slice(closer))) others.push(doi.replace(/[.,;:]+$/, ""));
    doi = doi.slice(0, closer);
  }
  // "10.1/abc(accessed", "10.1/abc.[Online"
  const bracket = doi.match(/[([{](?=[A-Za-z]*$)/);
  if (bracket && count(doi, bracket[0]) > count(doi, { "(": ")", "[": "]", "{": "}" }[bracket[0]]!)) {
    doi = doi.slice(0, bracket.index);
  }

  doi = doi.replace(/(?<=\d)\.?[[(](?:online|internet|accessed|cited|epub|pdf)\b.*$/i, "");

  const untrimmed = doi;
  doi = trimDoiTail(doi);
  if (ctx.emphasis) doi = trimDoiTail(doi.replace(ctx.emphasis === "*" ? /\*+$/ : /_+$/, ""));
  doi = trimDoiTail(doi.replace(/\*+$/, ""));
  // A DOI that really ends in a period or a bracket is rare, but exists
  const ending = untrimmed.replace(/[,;:]+$/, "");
  if (doi !== ending && /^[.)]+$/.test(ending.slice(doi.length))) others.push(ending);

  if (ctx.page) {
    let cleaned = cleanDoiCandidate(doi);
    if (ctx.biorxiv) cleaned = cleaned.replace(/(?:v\d+)?(?:\.(?:full|abstract|supplementary-material))*(?:\.pdf)?$/i, "");
    if (cleaned !== doi) {
      others.push(doi);
      doi = cleaned;
    }
  } else if (ctx.url) {
    doi = doi.replace(/\/+$/, "");
  }

  // A SICI ends with its check character; what a separator puts after it is the next column
  const sici = doi.match(/^.*?CO;2-[\w#](?=[,;])/i);
  if (sici) {
    others.push(doi);
    doi = sici[0];
  }

  // A word stuck to the end without a space: ".Available", ",Smith", "001and"
  const word = doi.match(/(?<=[\d)\]])(?:[.:](?=\p{Lu}\p{Ll}{2,})|[.]?(?=(?:and|or|\u0219i|si|Available|Accessed|Retrieved|Published|Get|View|Download|Copyright|PubMed|Google|Crossref|CrossRef)\b))[^/]*$/u)
    ?? (/CO;|\(SICI\)/i.test(doi) ? null : doi.match(ctx.column ? /[,;].*$/u : /;.*$|,(?=\p{L}|\d{4}\b)[^/]*$/u));
  if (word && word[0]) {
    others.push(doi);
    doi = trimDoiTail(doi.slice(0, word.index));
  }

  if (/[\p{L}\p{N}]_+$/u.test(doi)) {
    others.push(doi);
    doi = doi.replace(/_+$/, "");
  }
  // "10.1/a1,12-19": the next column, or part of the DOI
  const comma = word ? -1 : doi.search(/,(?=\d)/);
  if (comma > 0 && !/CO;|\(SICI\)/i.test(doi)) others.push(doi.slice(0, comma));

  if (!plausible(doi, ctx)) return null;
  return { value: doi, alternatives: others, length };
}

function plausible(doi: string, ctx: Context): boolean {
  const m = doi.match(/^10\.\d{4,9}(?:\.\d+)*\/(.+)$/);
  if (!m || /[-/_:]$/.test(doi)) return false;
  const suffix = m[1];
  if (ctx.labelled) return /[\p{L}\p{N}]/u.test(suffix);
  // Without a label, "10.2019/20" reads as a number
  return (suffix.length >= 3 || /\p{L}\d|\d\p{L}/u.test(suffix)) && /[\p{L}\p{N}]/u.test(suffix) && !/^\d{1,4}$/.test(suffix);
}

/** How much of the text is the identifier itself: the punctuation after it is not */
function writtenLength(text: string, value: string): number {
  return text.startsWith(value) ? value.length : trimDoiTail(text).length;
}

function findDois(text: string): Found[] {
  const found: Found[] = [];
  const re = new RegExp(DOI_START.source, "gi");
  let last = -1;
  for (let m; (m = re.exec(text));) {
    const start = m.index;
    const before = text.slice(Math.max(0, start - 12), start);
    // Part of a longer number or a version. A comma is the column before it in a table saved as text,
    // a period the end of a page range or a year: "2020,10.1038/x", "2020.10.1038/x"
    const follows = last >= 0 && start - last <= 1;
    if (/(?:^|[^a-z])v(?:\d+\.)*\.?$/i.test(before)) continue;
    if (!follows && !/%2F$/i.test(before) && (/\d$/.test(before) || /\d\.$/.test(before) && !/(?:(?<![\d.])(?:1[89]|20)\d\d|\d-\d{2,6})\.$/.test(before))) continue;
    const ctx = contextOf(text, start);
    let token = tokenAt(text, start);
    const readings: Array<{ value: string; alternatives: string[]; end: number; shown: number; likely: boolean }> = [];
    const whole = readDoiToken(token.text, ctx);
    if (whole) readings.push({
      ...whole, end: start + whole.length, likely: true,
      shown: start + writtenLength(token.text.slice(0, whole.length), whole.value),
    });

    // Broken over lines, possibly more than once; not when something ends it inside
    let joined = token.text;
    for (let i = 0; i < 3 && (!whole || whole.length === token.text.length); i++) {
      const broken = continuation(text, { ...token, text: joined });
      if (!broken) break;
      joined += broken.next.text;
      token = { ...broken.next };
      const read = readDoiToken(joined, ctx);
      if (!read) continue;
      const end = broken.next.start + Math.max(0, read.length - (joined.length - broken.next.text.length));
      const likely = broken.likely || readings.length === 0;
      // A hyphen at the break may have been added by the typesetter
      const half = joined.length - broken.next.text.length;
      if (joined[half - 1] === "-") {
        read.alternatives.push(trimDoiTail(read.value.slice(0, half - 1) + read.value.slice(half)));
      }
      const written = writtenLength(broken.next.text.slice(0, end - broken.next.start), read.value);
      readings.push({ ...read, end, shown: broken.next.start + written, likely });
    }
    if (readings.length === 0) continue;

    let best = 0;
    for (let i = 1; i < readings.length; i++) if (readings[i].likely) best = i;
    const chosen = readings[best];
    const alternatives = [...new Set([
      ...chosen.alternatives,
      ...readings.filter((_, i) => i !== best).reverse().map(r => r.value),
    ])].filter(a => a.toLowerCase() !== chosen.value.toLowerCase() && /^10\.\d{4,9}[.\d]*\/./.test(a));
    last = chosen.end;
    found.push({
      kind: "DOI", value: chosen.value, start, end: Math.max(chosen.shown, start + 1),
      alternatives: alternatives.length ? alternatives.slice(0, 4) : undefined,
    });
    re.lastIndex = Math.max(chosen.end, start + m[0].length);
  }
  return found;
}

// ---------------------------------------------------------------------------
// PMID, PMCID, ISBN

/** Text with the ranges already read blanked out, so they are not read twice */
function blank(text: string, ranges: Array<{ start: number; end: number }>): string {
  const chars = text.split("");
  for (const r of ranges) for (let i = r.start; i < r.end && i < chars.length; i++) {
    if (chars[i] !== "\n") chars[i] = "\u0001";
  }
  return chars.join("");
}

function each(re: RegExp, text: string, fn: (m: RegExpExecArray) => void) {
  for (let m; (m = re.exec(text));) fn(m);
}

function findPmids(text: string): Found[] {
  const found: Found[] = [];
  const add = (digits: string, start: number) => {
    const value = digits.replace(/^0+/, "");
    if (value) found.push({ kind: "PMID", value, start, end: start + digits.length });
  };
  // One label may head a list: "PMIDs: 123, 456 and 789"
  each(/(?<![a-z])(?:PMIDs?|PubMed[ \t]*(?:PMID|ID)|PubMed[ \t]*(?=:[ \t]*\d{6}))(?![a-z])[ \t]*[:=#]?[ \t]*\n?[ \t]*(?=\d)/gi, text, (m) => {
    const list = /(\d{1,9})(?![\d]|\.\d)([ \t]*(?:[,;]|and\b|\u0219i\b)[ \t]*(?=\d))?/y;
    list.lastIndex = m.index + m[0].length;
    let first = true;
    for (let n; (n = list.exec(text));) {
      // Past the first, a short number is a year or a page
      if (first || n[1].length >= 6) add(n[1], n.index);
      first = false;
      if (!n[2]) break;
    }
  });
  each(/(?:pubmed\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov\/pubmed|europepmc\.org\/(?:article|abstract)\/med)\/(\d{1,9})(?!\d)/gi, text,
    m => add(m[1], m.index + m[0].length - m[1].length));

  // A column or a list headed "PMID"
  let column = -1;
  let at = 0;
  for (const line of text.split("\n")) {
    const cells = line.split("\t");
    const header = cells.findIndex(c => /^\W*PMIDs?\W*$/i.test(c));
    if (header >= 0) column = header;
    else if (column >= 0 && line.trim()) {
      const cell = cells[column]?.match(/^\s*(\d{4,9})\s*$/);
      if (cell) {
        const offset = cells.slice(0, column).reduce((n, c) => n + c.length + 1, 0);
        add(cell[1], at + offset + cells[column].indexOf(cell[1]));
      } else column = -1;
    }
    at += line.length + 1;
  }
  return found;
}

function findPmcids(text: string): Found[] {
  const found: Found[] = [];
  each(/(?<![A-Za-z0-9])(?:PMCID[ \t]*:?[ \t]*(?:PMC)?|PMC[ \t]?)(\d{4,9})(?![\d]|\.\d)/g, text, (m) => {
    const prefix = m[0].lastIndexOf("PMC");
    const start = m.index + (prefix >= 0 ? prefix : m[0].length - m[1].length);
    found.push({ kind: "PMCID", value: "PMC" + m[1], start, end: m.index + m[0].length });
  });
  return found;
}

function findIsbns(text: string): Found[] {
  const found: Found[] = [];
  const add = (raw: string, start: number) => {
    const value = normalizeISBN(raw);
    if (value) found.push({ kind: "ISBN", value, start, end: start + raw.length });
    return !!value;
  };
  const labelled: Array<{ start: number; end: number }> = [];
  each(/(?<![a-z])e?-?ISBN(?:[ \t-]?1[03](?![\d-]))?(?![a-z])(?:[ \t]*\([a-z. ]{1,20}\))?[ \t]*[:=#]?[ \t]*\n?[ \t]*(?=\d)/gi, text, (m) => {
    const list = /(\d[\d \-]{7,20}[\dXx])(?![\dXx])(?:[ \t]*\([a-z. ]{1,20}\))?([ \t]*[,;/][ \t]*(?=\d))?/y;
    list.lastIndex = m.index + m[0].length;
    for (let n; (n = list.exec(text));) {
      // "978-0-306-40615-7 2nd ed": take the groups that make a valid number
      let raw = n[1];
      while (!add(raw, n.index) && /[ ]\d*[\dXx]?$/.test(raw)) raw = raw.slice(0, raw.lastIndexOf(" "));
      labelled.push({ start: n.index, end: n.index + n[1].length });
      if (!n[2]) break;
    }
  });
  each(/openlibrary\.org\/isbn\/([\d-]{9,16}[\dXx])(?![\dXx])/gi, text, (m) => {
    const start = m.index + m[0].length - m[1].length;
    if (add(m[1], start)) labelled.push({ start, end: start + m[1].length });
  });
  // Without a label: 978/979 numbers, and ISBN-10 written in its four groups
  const rest = blank(blank(text, labelled), urls(text));
  const phone = (at: number) => /(?:tel|phone|fax|mobil|issn)\W*(?:\+\d*\W*)?$/i.test(rest.slice(Math.max(0, at - 12), at));
  const bare = /(?<![\w+\-./])(?:97[89](?:[ -]?\d){10}|(?=[\d-]{12}[\dXx](?![\w-]))\d{1,5}-\d{1,7}-\d{1,7}-[\dXx])(?![\w-]|[./]\d)/g;
  each(bare, rest, (m) => {
    if (!phone(m.index)) add(m[0], m.index);
  });
  return found;
}

function urls(text: string): Array<{ start: number; end: number }> {
  const found: Array<{ start: number; end: number }> = [];
  each(/(?:https?:\/\/|www\.)[^\s"<>]+/gi, text, m => found.push({ start: m.index, end: m.index + m[0].length }));
  return found;
}

// ---------------------------------------------------------------------------
// References without an identifier

const MARKER = /^\s*(?:[-*\u2022\u00b7\u25aa\u25cf\u2013]|\[\d{1,4}\]|\(\d{1,4}\)|\d{1,4}[.)](?=\s))\s*/;
const YEAR = /(?<!\d)(?:1[5-9]|20)\d\d[a-z]?(?!\d)/;
const NAME = "\\p{Lu}[\\p{L}'\\u2019\\-]+";
const AUTHORS_FIRST = new RegExp(
  "^(?:(?:(?:van|von|de|del|der|da|di|le|la) )*" +
  // Harvard "Smith, J.A.", Vancouver "Smith JA," or "Smith JA."
  `(?:${NAME}(?:[ \\-]${NAME})?(?:, ?(?:\\p{Lu}\\.[ \\-]?){1,4}| \\p{Lu}{1,3}[,.](?= ))` +
  `|${NAME} et al\\.?,? ?\\(?\\d{4}[a-z]?\\)?[.,:])` +
  "|\\p{Lu}[^.:!?()]{2,80}\\(\\d{4}[a-z]?\\)[.,]? [\\p{Lu}'\"\\u2018\\u201c])", "u");
const JOURNAL = /(?<!\d)(?:19|20)\d\d[^;.\n]{0,12};\s?\d+\s?(?:\(|:)/;

export function looksLikeReference(line: string): boolean {
  const text = line.replace(MARKER, "").trim();
  if (text.length < 25 || text.length > 1500 || !YEAR.test(text)) return false;
  return AUTHORS_FIRST.test(text) || JOURNAL.test(text);
}

interface Unit { text: string; start: number; end: number }

/** Lines, with those of one wrapped reference put back together */
function units(text: string): Unit[] {
  const out: Unit[] = [];
  let at = 0;
  let open = false;
  for (const line of text.split("\n")) {
    const start = at;
    at += line.length + 1;
    const trimmed = line.trim();
    if (!trimmed) {
      open = false;
      continue;
    }
    const last = out[out.length - 1];
    const wraps = open && !MARKER.test(line)
      && (/^[\p{Ll}(]/u.test(trimmed) || /[,&\-:;]$/.test(last.text)
        // A label or a link alone under the reference it belongs to
        || /^(?:doi\b|pmid|pmcid|isbn|https?:|available\b|10\.\d{4})/i.test(trimmed));
    if (wraps) {
      last.text += " " + trimmed;
      last.end = start + line.length;
    } else {
      out.push({ text: trimmed, start, end: start + line.length });
    }
    open = true;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Web pages

/** Volume, issue or pages: the link of such a reference leads to an article, which has better sources than its page */
const IN_A_JOURNAL = /\d\s?\(\d+\)|(?<!\p{L})(?:vol|no|nr|pp?)\.\s?\d|;\s?\d+\s?[:(]|(?<!\p{L})(?:journal|revista)(?!\p{L})/iu;

/**
 * Links that are themselves what is cited: alone on their line, or in a
 * reference that says where and when the page was read. Any other link in a
 * text is left alone.
 */
/** "Imagine preluată de la …", "Figure 2. … Available from: …": where a picture comes from, not a reference */
const CAPTION = /^[\s\p{P}]*(?:(?:sursa|source|credite?|copyright)\s+(?:of\s+)?(?:the\s+)?(?:imagin|foto|fig|image|photo|picture|grafic|tabel|table)|(?:(?:supplementary|supplemental|suplimentar[aă]?|extended\s+data|online|e(?=fig|tab))\s*)?(?:fig(?:ur[aăe]|ure)?|tab(?:el(?:ul)?|le)|imagine[a]?|foto(?:grafi[ae])?|image|photo(?:graph)?|schem[aă]|grafic(?:ul)?|chart)(?!\p{L})[.:]?\s*(?:[SA]?\d|(?:preluat|adaptat|reprodus|disponibil|taken|adapted|reproduced|retrieved|available|from|sursa|source|credit)))/iu;

function findPages(text: string, all: Unit[], named: Found[], unused: string[]): Found[] {
  const found: Found[] = [];
  const others = blank(text, named);
  for (const unit of all) {
    const rest = others.slice(unit.start, unit.end);
    if (!/https?:\/\/|www\./i.test(rest)) continue;
    const inside = named.filter(n => n.start < unit.end && n.end > unit.start);
    const nothingElse = (s: string) =>
      onlyLabels(s.replace(new RegExp(MARKER.source, "gm"), " ").replace(LINK, " ").replace(/\b(?:doi|pmid|pmcid|isbn)\b/gi, " "));
    if (!nothingElse(rest)) {
      // Identifiers alone on the lines around a reference to a page are other items of the list
      let at = unit.start;
      const own = rest.split("\n").filter(line => {
        const [start, end] = [at, at + line.length];
        at = end + 1;
        return !(inside.some(n => n.start < end && n.end > start) && nothingElse(line));
      }).join("\n");
      if (own.includes("\u0001") || CAPTION.test(own.replace(MARKER, "")) || !ACCESS.test(own) || IN_A_JOURNAL.test(own.replace(LINK, " "))) {
        for (const line of rest.split("\n")) {
          const link = line.includes("\u0001") ? undefined : linkAlone(line.replace(MARKER, ""));
          if (link) unused.push(link);
        }
        continue;
      }
    }
    each(new RegExp(LINK.source, "gi"), rest, (m) => {
      const value = trimLink(m[0]);
      // "https://doi.org/" left of a DOI, or a search page typed without an address
      if (!/^https?:\/\/[^/\s]+\.\p{L}{2,}(?:[:/?#]|$)/iu.test(value) || /^https?:\/\/(?:dx\.)?doi\.org\b/i.test(value)) return;
      const start = unit.start + m.index;
      // The link an identifier was read from names that work
      if (inside.some(n => n.start < start + m[0].length && n.end > start)) return;
      found.push({ kind: "URL", value, start, end: start + m[0].length });
    });
  }
  // One link and nothing else is an ordinary search
  return found.length === 1 && !named.length && linkAlone(text) ? [] : found;
}

// ---------------------------------------------------------------------------

export function extractIdentifiers(input: string): Extraction {
  const clean = readText(String(input ?? ""));
  const { text, from, links } = clean;
  const dois = findDois(text);
  const others = blank(text, dois);
  const pmcids = findPmcids(others);
  const pmids = findPmids(others);
  const isbns = findIsbns(blank(others, [...pmcids, ...pmids]));
  const all = units(text);
  const unused: string[] = [];
  const named = [...dois, ...pmids, ...pmcids, ...isbns];
  const found = [...named, ...findPages(text, all, named, unused)].sort((a, b) => a.start - b.start);

  const ids: ExtractedId[] = [];
  const seen = new Map<string, { id: ExtractedId; at: number }>();
  let duplicates = 0;
  for (const f of found) {
    const key = f.kind + ":" + f.value.toLowerCase();
    const first = seen.get(key);
    if (first) {
      // The target and the label of one link are one mention
      if (!links.some(([a, b]) => first.at >= a && first.at < b && f.start >= a && f.start < b)) duplicates++;
      const more = [...new Set([...(first.id.alternatives ?? []), ...(f.alternatives ?? [])])];
      if (more.length) first.id.alternatives = more.slice(0, 4);
      continue;
    }
    const start = from[f.start];
    const end = from[f.end - 1] + 1;
    const id: ExtractedId = { kind: f.kind, value: f.value, raw: input.slice(start, end), start, end };
    if (f.alternatives) id.alternatives = f.alternatives;
    seen.set(key, { id, at: f.start });
    ids.push(id);
  }

  const loose: string[] = [];
  let next = 0;
  for (const unit of all) {
    while (next < found.length && found[next].end <= unit.start) next++;
    if (next < found.length && found[next].start < unit.end) continue;
    if (looksLikeReference(unit.text)) loose.push(unit.text.replace(MARKER, ""));
  }
  const taken = new Set(ids.map(i => i.value));
  const left = [...new Set(unused)].filter(link => !taken.has(link));
  return { ids, duplicates, loose: [...new Set(loose)], ...(left.length ? { unused: left } : {}) };
}
