import { cleanAbstract } from "../../utils/abstract-text";
import type { Author, PaperResult, SearchResponse } from "./types";
import { lookupCrossRefDOI } from "./crossref";
import { normalizeDoi } from "../utils/doi";
import { withoutTracking } from "../utils/url-identifiers";
import type { Need } from "../source-consent";
import { serviceOfPage, translatorNeeds } from "./translator-services";
import {
  bareTitle, cleanCreators, isHomeTitle, dayShown, daysIn, likelySite, namesOfTags, surelyOwner, WRITTEN_DAY_IN, withoutDegrees, isoDate, nameOfFront, nameOrNothing, namesHost, plain, recase, spellsOut, titleParts,
} from "../utils/web-metadata";

/** A page listing several works (search results, a table of contents) yields at most this many. */
const MAX_PAGE_ITEMS = 10;
const PAGE_TIMEOUT_MS = 20000;
/** The front page of a site is asked only for the site's name */
const HOME_TIMEOUT_MS = 6000;
/** How long the hidden browser may spend getting past a robot check. */
const BROWSER_WAIT_MS = 20000;
const BROWSER_POLL_MS = 1000;
/** Answers that mean "not for scripts", which a real browser often gets past. */
const BLOCKED_STATUS = new Set([0, 401, 403, 429, 503]);
const PDF_NOTICE = "The link opens a PDF: check its title, author and date before citing";
const NO_PAGE_NOTICE = "The site would not show the page, so the record holds only what the link says; check the title before citing";

interface LoadedPage {
  html: string;
  finalUrl: string;
  /** The link opens a PDF; `html` is then the text of the file as far as it can be read */
  pdf?: boolean;
}

/** What may be contacted while a page is read. */
export interface PageGate {
  allows(source: string): boolean;
  /** Ask the user about what is not allowed yet; false leaves it unused. */
  ask(needs: Need[]): boolean;
}

const OPEN: PageGate = { allows: () => true, ask: () => true };

/**
 * Read the reference a web page describes, with the same translators the
 * Zotero Connector uses, but without saving anything: the items come back as
 * translator JSON and are only stored when the user adds or cites one.
 * Pages no translator recognises still give a "webpage" record built from
 * their meta tags and body (title, authors, date, site, access date).
 * Sites that refuse plain requests are opened in a hidden browser, which gets
 * past most robot checks; when even that fails the record comes from the link.
 */
export async function translateWebPage(url: string, gate: PageGate = OPEN): Promise<SearchResponse> {
  const start = Date.now();
  const page = await fetchPage(url) ?? await loadInBrowser(url);
  if (page?.pdf) return pdfResponse(page, gate, start);
  if (!page) {
    const results = [paperFromTranslatorItem(webpageFromURL(url), url)];
    return { source: "Web", results, totalCount: 1, searchTimeMs: Date.now() - start, notice: NO_PAGE_NOTICE };
  }

  // A redirect can end on the page of a service that was not named
  const owner = serviceOfPage(page.finalUrl);
  if (owner && !gate.allows(owner) && !gate.ask([{ source: owner, why: "read its page" }])) {
    return { source: "Web", results: [], totalCount: 0, searchTimeMs: Date.now() - start };
  }

  const parsed = new DOMParser().parseFromString(page.html, "text/html");
  const doc = Zotero.HTTP.wrapDocument(parsed, page.finalUrl);

  let translated: Translated = { items: [], generic: false };
  try {
    translated = await runTranslators(doc, gate);
  } catch (err) {
    Zotero.log("[InstantCite] Web translation failed for " + page.finalUrl + ": " + err);
  }
  let items = translated.items;
  // Cleaned here, so that the record saved as the translator wrote it holds no markup.
  for (const item of items) if (item.abstractNote) item.abstractNote = cleanAbstract(item.abstractNote);
  if (items.length === 1 && translated.generic) {
    // The generic translator misses tags written as property= (ResearchGate
    // does that) and then falls back to the page's own title and date.
    applyCitationTags(items[0], citationTags(parsed));
  }
  if (items.length === 0 || (items.length === 1 && SITE_FIELD[items[0].itemType])) {
    let described = describePage(parsed, page.finalUrl);
    if (described.unnamed) described = describePage(parsed, page.finalUrl, await homeName(page.finalUrl));
    const fromPage = described.record;
    if (items.length === 0) items = [fromPage];
    else if (translated.generic) items = [ordinaryPage(items[0], fromPage, parsed)];
    else fillThinItem(items[0], fromPage);
  }
  for (const item of items) item.title = stripFileLabel(clean(item.title));

  if (gate.allows("CrossRef") && translated.generic && items.length === 1) {
    const canonical = await canonicalRecord(items[0]);
    if (canonical) {
      return { source: "Web", results: [canonical], totalCount: 1, searchTimeMs: Date.now() - start };
    }
  }
  const results = items.slice(0, MAX_PAGE_ITEMS).map(item => paperFromTranslatorItem(item, page.finalUrl));
  return { source: "Web", results, totalCount: results.length, searchTimeMs: Date.now() - start };
}

/**
 * A record read by the generic translator from a page that names the work's
 * DOI (a repository or a social site showing someone else's article) is only
 * as good as that page; the DOI's own registration is the reference.
 */
async function canonicalRecord(item: Record<string, any>): Promise<PaperResult | undefined> {
  const doi = normalizeDoi(item.DOI) || doiFromExtra(item.extra);
  if (!doi) return undefined;
  try {
    return (await lookupCrossRefDOI(doi)).results[0];
  } catch (err) {
    Zotero.log("[InstantCite] CrossRef lookup for the page's DOI failed: " + err);
    return undefined;
  }
}

/**
 * The page by a plain request, or null when the site turned the request away
 * (401/403/429/503 or a robot-check page) and a browser should try instead.
 */
/**
 * Old pages name their charset only in a meta tag, which a request does not
 * read: "�ngrijirea r�nilor". Asked for again as bytes (Zotero's own
 * responseCharset option fails) and read as the page says.
 */
async function inItsCharset(url: string, html: string, timeout: number): Promise<string | undefined> {
  const charset = html.slice(0, 4096).match(/<meta[^>]+charset\s*=\s*["']?\s*([\w:-]+)/i)?.[1];
  if (!charset || /^utf-?8$/i.test(charset)) return undefined;
  try {
    const resp: any = await Zotero.HTTP.request("GET", url, {
      timeout, responseType: "arraybuffer", headers: { Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8" }, errorDelayMax: 0, noRetryOnThrottle: true,
    } as any);
    return new TextDecoder(charset).decode(new Uint8Array(resp.response));
  } catch (err) {
    Zotero.log("[InstantCite] The page could not be read as " + charset + ": " + err);
    return undefined;
  }
}

async function fetchPage(url: string, timeout = PAGE_TIMEOUT_MS): Promise<LoadedPage | null> {
  // No custom User-Agent: many publishers refuse unknown agents, and Zotero's
  // own matches what the Connector sends.
  let resp: any;
  try {
    resp = await Zotero.HTTP.request("GET", url, {
      timeout,
      responseType: "text",
      headers: { Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8" },
      successCodes: false,
      errorDelayMax: 0,
      noRetryOnThrottle: true,
    } as any);
  } catch (err) {
    Zotero.log("[InstantCite] Page request failed for " + url + ": " + err);
    return null;
  }
  if (BLOCKED_STATUS.has(resp.status)) return null;
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`HTTP ${resp.status} for the page`);
  }
  let html: string = resp.responseText ?? "";
  if (/application\/(?:x-)?pdf/i.test(resp.getResponseHeader?.("Content-Type") ?? "") || html.startsWith("%PDF-")) {
    return { html, finalUrl: resp.responseURL || url, pdf: true };
  }
  if (html.includes("\ufffd")) html = await inItsCharset(url, html, timeout) ?? html;
  if (isBotCheckPage(new DOMParser().parseFromString(html, "text/html"), html)) return null;
  return { html, finalUrl: resp.responseURL || url };
}

/**
 * Open the page in Zotero's hidden browser (a real Gecko page that runs the
 * site's scripts, as the Connector's own snapshot does) and wait until the
 * robot check, if any, gives way to the page. Null when it never does.
 */
async function loadInBrowser(url: string): Promise<LoadedPage | null> {
  let browser: any;
  try {
    const { HiddenBrowser } = ChromeUtils.importESModule("chrome://zotero/content/HiddenBrowser.mjs") as any;
    // No separate cookie context: with userContextId the browser never gets a
    // browsing context and load() fails.
    browser = new HiddenBrowser({});
    await browser._createdPromise;
    try {
      await browser.load(url);
    } catch (err) {
      // load() gives up after a few seconds on slow pages and challenge
      // redirects; the page keeps loading, so carry on polling.
      Zotero.log("[InstantCite] Hidden browser load for " + url + ": " + err);
    }
    const deadline = Date.now() + BROWSER_WAIT_MS;
    while (Date.now() < deadline) {
      try {
        const data = await browser.getPageData(["channelInfo", "documentHTML"], { timeout: 5000 });
        const status = data.channelInfo?.responseStatus ?? 0;
        const html: string = data.documentHTML ?? "";
        if (status >= 400 && !BLOCKED_STATUS.has(status)) return null;
        if (status >= 200 && status < 300 && html
          && !isBotCheckPage(new DOMParser().parseFromString(html, "text/html"), html)) {
          return { html, finalUrl: browser.currentURI?.spec || url };
        }
      } catch {
        // The challenge navigates away while the page is being read; ask again.
      }
      await new Promise(resolve => setTimeout(resolve, BROWSER_POLL_MS));
    }
    Zotero.log("[InstantCite] Hidden browser never got past the robot check for " + url);
    return null;
  } catch (err) {
    Zotero.log("[InstantCite] Hidden browser failed for " + url + ": " + err);
    return null;
  } finally {
    try {
      browser?.destroy();
    } catch {
      // already gone
    }
  }
}

/** Zotero's generic translator for citation_*, Dublin Core, Open Graph and JSON-LD tags. */
const EMBEDDED_METADATA = "951c027d-74ac-47d4-a107-9c3069ab7b48";

interface Translated {
  items: any[];
  /** Read by the generic translator rather than one written for the site */
  generic: boolean;
}

async function runTranslators(doc: Document, gate: PageGate): Promise<Translated> {
  const translators = permittedTranslators(await withDocument(doc).getTranslators() ?? [], doc, gate);
  if (translators.length) {
    try {
      // Every matching translator, best first: when one fails Zotero moves on to the next.
      const items = await translateWith(doc, translators);
      if (items.length > 0) return { items, generic: translators[0].translatorID === EMBEDDED_METADATA };
    } catch (err) {
      Zotero.log("[InstantCite] Site translator failed: " + err);
    }
  }
  // Site translators often download an export file the site refuses to
  // scripts (Wiley answers 403), and a matching site translator keeps the
  // generic one out of the list; the tags in the page still describe the work.
  if (translators.some((t: any) => t.translatorID === EMBEDDED_METADATA)) return { items: [], generic: true };
  return { items: await translateWith(doc, EMBEDDED_METADATA), generic: true };
}

/**
 * The matching translators that contact nothing switched off. The best one is
 * asked about rather than dropped, since without it details are lost; after a
 * no the page is read by what is left, down to its own tags.
 */
function permittedTranslators(matching: any[], doc: Document, gate: PageGate): any[] {
  const needs = matching.map((t: any) => translatorNeeds(t.translatorID, doc));
  const open = (list: Need[]) => list.every(need => gate.allows(need.source));
  for (const list of needs) {
    if (open(list) || gate.ask(list)) break;
  }
  return matching.filter((_, i) => open(needs[i]));
}

function withDocument(doc: Document): any {
  const translate = new Zotero.Translate.Web();
  translate.setDocument(doc);
  return translate;
}

async function translateWith(doc: Document, translators: any): Promise<any[]> {
  const translate = withDocument(doc);
  translate.setTranslator(translators);
  // Multi-item pages ask which items to save; take the first ones and let
  // the result list do the choosing.
  translate.setHandler("select", (_t: unknown, items: Record<string, string>, callback: (s: Record<string, string>) => void) => {
    const chosen: Record<string, string> = {};
    for (const key of Object.keys(items).slice(0, MAX_PAGE_ITEMS)) chosen[key] = items[key];
    callback(chosen);
  });
  const items = await translate.translate({ libraryID: false, saveAttachments: false });
  return Array.isArray(items) ? items.filter(i => i && i.itemType && i.itemType !== "note" && i.itemType !== "attachment") : [];
}

/** Markers only robot-check pages carry; normal pages never include them. */
const BOT_CHECK_MARKERS = /_cf_chl_opt|cf-chl-widget|id="challenge-(?:form|stage|running)"|captcha-delivery\.com|id="px-captcha"|bm-verify/i;

/**
 * Anti-bot interstitials (Akamai, Cloudflare and the like) come back as
 * HTTP 200 with a script and a self-refresh instead of the page; recording
 * one would store the check, not the work. Their titles are translated into
 * the browser's language, so the markup is checked as well as the title.
 */
export function isBotCheckPage(doc: Document, html: string): boolean {
  const refresh = doc.querySelector('meta[http-equiv="refresh" i]')?.getAttribute("content") ?? "";
  if (/verify|challenge|captcha/i.test(refresh)) return true;
  const title = doc.querySelector("title")?.textContent?.trim() ?? "";
  if (/^(just a moment|attention required|access denied|checking your browser|please wait|one moment|verifying)/i.test(title)) {
    return true;
  }
  const hasMeta = Boolean(metaContent(doc, "og:title", "citation_title", "description"));
  if (!hasMeta && BOT_CHECK_MARKERS.test(html)) return true;
  // A near-empty page with no title and no description has nothing to cite.
  return !title && !hasMeta && html.length < 5000;
}

function metaContent(doc: Document, ...names: string[]): string {
  for (const name of names) {
    const el = doc.querySelector(`meta[name="${name}" i], meta[property="${name}" i]`);
    const value = el?.getAttribute("content")?.trim();
    if (value) return value;
  }
  return "";
}

function clean(text: string | null | undefined): string {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

/** schema.org types that describe the work on the page, best first. */
const WORK_TYPES = ["ScholarlyArticle", "MedicalScholarlyArticle", "NewsArticle", "ReportageNewsArticle",
  "AnalysisNewsArticle", "OpinionNewsArticle", "BlogPosting", "SocialMediaPosting", "TechArticle", "Report",
  "Article", "Legislation", "Book", "Chapter", "Thesis", "CreativeWork", "MedicalWebPage", "WebPage"];

type LdNode = Record<string, any>;

const ldTypes = (node: LdNode): string[] =>
  ([] as string[]).concat(node["@type"] ?? []).map(t => String(t).replace(/^https?:\/\/schema\.org\//i, ""));

/** Every described object of the page's JSON-LD, from each script block and @graph, with its references filled in. */
function jsonLdNodes(doc: Document): LdNode[] {
  const found: LdNode[] = [];
  const visit = (node: any, depth: number) => {
    if (!node || typeof node !== "object" || depth > 4) return;
    if (Array.isArray(node)) {
      node.forEach(n => visit(n, depth + 1));
      return;
    }
    if (node["@type"]) found.push(node);
    if (node["@graph"]) visit(node["@graph"], depth + 1);
    if (node.mainEntity) visit(node.mainEntity, depth + 1);
  };
  for (const script of Array.from(doc.querySelectorAll('script[type="application/ld+json" i]'))) {
    const text = script.textContent ?? "";
    // Broken JSON-LD is common, two objects in a row most of all; the other sources still count.
    for (const json of [text, "[" + text.trim().replace(/\}\s*\{(?=\s*")/g, "},{") + "]"]) {
      try {
        visit(JSON.parse(json), 0);
        break;
      } catch {
        // try the next reading
      }
    }
  }
  const byId = new Map(found.filter(n => n["@id"] && n.name).map(n => [n["@id"], n]));
  const whole = (value: any): any => Array.isArray(value) ? value.map(whole)
    : value && typeof value === "object" && !value.name && byId.has(value["@id"]) ? byId.get(value["@id"]) : value;
  return found.map(node => {
    const filled = { ...node };
    for (const field of ["author", "creator", "publisher", "isPartOf"]) if (node[field]) filled[field] = whole(node[field]);
    return filled;
  });
}

/** The JSON-LD object describing the page's work. */
export function jsonLdWork(doc: Document): LdNode | undefined {
  const rank = (node: LdNode) => {
    const ranks = ldTypes(node).map(t => WORK_TYPES.indexOf(t)).filter(i => i >= 0);
    return ranks.length ? Math.min(...ranks) : -1;
  };
  return jsonLdNodes(doc)
    .filter(node => rank(node) >= 0)
    .sort((a, b) => rank(a) - rank(b))[0];
}

const ORGANIZATION = /Organi[sz]ation$|^(?:Corporation|CollegeOrUniversity|Brand|Hospital|MedicalClinic|GovernmentOffice)$/;

function ldText(value: any): string {
  if (Array.isArray(value)) return ldText(value[0]);
  if (value && typeof value === "object") return clean(value.name ?? value["@value"] ?? "");
  return clean(value);
}

/** Authors from a JSON-LD author/creator value: text, Person, Organization or a list of them. */
function ldCreators(value: any): Record<string, string>[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const creators: Record<string, string>[] = [];
  for (const entry of list) {
    if (typeof entry === "string") {
      creators.push(...splitAuthorText(entry).map(splitName));
    } else if (entry && typeof entry === "object") {
      const types = ldTypes(entry);
      if (entry.familyName) {
        creators.push({ lastName: clean(entry.familyName), firstName: clean(entry.givenName), creatorType: "author" });
      } else if (entry.name) {
        const name = ldText(entry.name);
        if (types.some(t => ORGANIZATION.test(t))) creators.push({ name, creatorType: "author" });
        else if (name) creators.push(types.includes("Person") ? { ...splitName(name), declared: "person" } : splitName(name));
      }
    }
  }
  return creators;
}

/** Byline text ("By Jane Doe and John Smith") → separate names. */
function splitAuthorText(text: string): string[] {
  // Lower-case "de" only: "De Luca" is a surname, "de Ion Popescu" a Romanian byline.
  const stripped = withoutDegrees(clean(text).replace(/^(?:by|autor(?:i|ul)?|authors?)\s*:?\s+/i, "").replace(/^de\s+/, ""));
  let parts = stripped.split(/\s*;\s*|\s*\|\s*|\s+(?:and|și|si|&)\s+/i);
  // "Doe, Jane" is one name; "Jane Doe, John Smith" are two.
  if (parts.length === 1 && stripped.includes(",")) {
    const commaParts = stripped.split(/\s*,\s*/);
    if (commaParts.length > 1 && commaParts.every(p => p.includes(" "))) parts = commaParts;
  } else {
    parts = parts.flatMap(p => p.split(/\s*,\s*/).every(q => q.includes(" ")) ? p.split(/\s*,\s*/) : [p]);
  }
  return parts
    .map(withoutDegrees)
    .filter(n => n.length > 1 && n.length <= 80 && !/^https?:/i.test(n) && !/\d{3,}/.test(n));
}

const BYLINE_SELECTORS = [
  '[itemprop="author"] [itemprop="name"]', '[itemprop="author"]', '[rel="author"]',
  ".author-name", ".byline__name", ".byline-name", ".article-author", ".post-author", ".entry-author",
  ".byline a", ".author a", ".byline", ".author",
];

/** The article the page is about: the one with the heading, or the only one. A list of articles has none. */
function ownArticle(doc: Document): Element | null {
  const articles = Array.from(doc.querySelectorAll("article"));
  return articles.find(a => a.querySelector("h1")) ?? (articles.length === 1 ? articles[0] : null);
}

/** Authors named in the visible byline when the markup has no metadata for them. */
function bylineCreators(doc: Document): Record<string, string>[] {
  const article = ownArticle(doc);
  // The bylines of a list of articles belong to the articles
  if (!article && doc.querySelector("article")) return [];
  // The article's own byline first, so comment and sidebar authors stay out.
  const scopes: ParentNode[] = [article, doc.querySelector("main"), doc]
    .filter((s): s is NonNullable<typeof s> => Boolean(s));
  for (const scope of scopes) {
    for (const selector of BYLINE_SELECTORS) {
      const elements = Array.from(scope.querySelectorAll(selector)).slice(0, 10);
      const names = [...new Set(elements.flatMap(el =>
        splitAuthorText(el.getAttribute("content") || el.textContent || "")))];
      if (names.length > 0 && names.every(n => n.split(" ").length <= 6)) return names.map(splitName);
    }
  }
  return [];
}

const dateOf = (el: Element | null | undefined) =>
  dayShown(el?.getAttribute("content") || el?.getAttribute("datetime"), daysIn(el?.textContent)) || isoDate(el?.textContent);

const EVENT_CLASS = /^(?:tribe-)?events?(?:[-_]+(?:date|time|start|end|info|details?|meta|schedule|when|item|card|list|single|content|header|wrapper))*$/i;
/** A label that stands alone: "Când", "Data evenimentului"; "Evenimente" is a section of a newspaper */
const EVENT_LABEL = /^(?:(?:data|date|perioada|ziua)\s+(?:\p{L}+\s+){0,2}(?:eveniment|conferin|desf|event|[iî]nceper|sesiun)\p{L}*|when|c[aâ]nd|starts?|begins?|[iî]ncepe|deadline|termen(?:\s+limit[aă])?|event\s+date|start\s+date|date\s+and\s+time|data\s+[sș]i\s+ora)\s*[:\u2013-]?$/iu;
const BLOCK = /^(?:P|DIV|SECTION|ARTICLE|HEADER|FOOTER|MAIN|UL|OL|LI|DL|DT|DD|TABLE|TR|TD|TH|BR|HR|H[1-6]|FIGURE|ASIDE|NAV)$/;
const PUBLISHED_LABEL = /(?<!\p{L})(?:publicat[aă]?|postat[aă]?|published|posted|publication\s+date|data\s+public[aă]rii)(?:\s+(?:on|la|[iî]n|pe|data|de))*\s*[:\u2013-]?\s*$/iu;
/** "14 februarie", "Nov 30": a name with a number may also be "ora 19" */
const DAY_AND_MONTH = /(?<![\d.:])\d{1,2}(?:st|nd|rd|th)?\.?\s+(?:de\s+)?\p{L}{3,12}(?!\p{L})\.?|(?<!\p{L})\p{L}{3,12}\.?\s+\d{1,2}(?:st|nd|rd|th)?(?![\d.:])/gu;
const isDayAndMonth = (words: string) => isoDate(`${words.replace(/\.$/, "")} 2024`).length === 10;
const TIME_AGO = /^(?:(?:acum|[iî]n\s+urm[aă]\s+cu)\s+\p{N}*\s*(?:(?:o|un|dou[aă]|c[aâ]teva)\s+)?(?:de\s+)?\p{L}+|(?:an?|\d+)\s*\p{L}+\s+ago|\d+\s*(?:h|d|w|m|min|mins|hrs?|zile|ore)|ieri|azi|ast[aă]zi|yesterday|today|just\s+now)$/iu;
const HOUR = /(?<![\d.:])(?:(?<!\p{L})(?:la\s+)?(?:ora|orele|at)\s+)?\d{1,2}[:.]\d{2}(?::\d{2})?(?:\s*(?:[ap]\.?m\.?|EET|EEST|GMT|UTC|CET|CEST|BST|E[SD]?T))?(?![\d.:])/iu;
const WEEKDAY = /(?<!\p{L})(?:luni|mar[tț]i|miercuri|joi|vineri|s[aâ]mb[aă]t[aă]|duminic[aă]|(?:mon|tues|wednes|thurs|fri|satur|sun)day|mon|tue|wed|thu|fri|sat|sun)(?!\p{L})/giu;
/** The day a page was revised stands beside the first one only with its label */
const REVISION_LABEL = "(?<!\\p{L})(?:ultima\\s+(?:actualizare|modificare)|last\\s+(?:updated|modified|reviewed)|actualizat[aă]?|updated|modificat[aă]?|revised|reviewed)(?:\\s+(?:on|la|[iî]n|pe|data|de))*\\s*:?";
const REVISION = new RegExp(`${REVISION_LABEL}\\s*(?:${WEEKDAY.source}\\s*,?\\s*)?(?:${WRITTEN_DAY_IN.source})(?:[\\s,|]*${HOUR.source})?`, "giu");
const REVISION_BEFORE = new RegExp(`${REVISION_LABEL}$`, "iu");
/** The time it takes to read, how many read it, where to send it: known words, whatever the link says of itself */
const AROUND = new RegExp("(?<!\\p{L}|\\d)(?:" + [
  "(?:timp(?:ul)?\\s+(?:estimat\\s+)?de\\s+(?:citire|lectur[aă])|reading\\s+time)\\s*:?\\s*\\d+\\s*min(?:ute?|s)?",
  "\\d+[\\s-]*min(?:ute?|s)?\\s+(?:read|de\\s+(?:citit|citire|lectur[aă])|citire|lectur[aă])",
  "\\d+\\s*(?:de\\s+)?(?:comentari(?:i|u)|comments?|vizualiz[aă]ri|views?|afi[sș][aă]ri|citiri|shares?|distribuiri)",
  "(?:f[aă]r[aă]|niciun|las[aă]\\s+un|adaug[aă]\\s+(?:un\\s+)?)\\s*comentariu?i?|(?:no|leave\\s+a|add\\s+a)\\s+comments?|comentarii|comments?",
  "(?:share|distribuie|trimite)(?:\\s+(?:on|pe|prin|via)\\s+(?:x|facebook|twitter|linkedin|whatsapp|telegram|e-?mail))?",
  "facebook|twitter|linkedin|whatsapp|e-?mail|print|tip[aă]re[sș]te|copy\\s+link|copiaz[aă]\\s+(?:link|adresa)(?:ul)?",
].join("|") + ")(?!\\p{L})", "giu");
const SIGNED_BY = /(?<!\p{L})(?:de|by|autor(?:i|ul)?|authors?|scris|written|text|[sș]i|and|dr|prof)(?!\p{L})/giu;
/** The line below speaks of an occasion */
const OCCASION = /^(?:de\s+la\s+)?(?:ora|orele|at)\s+\d|^\d{1,2}[:.]\d{2}|^(?:loc(?:ul|a[tț]i\p{L}*)?|unde|where|venue|location|sala|intrarea|program|[iî]nscri\p{L}*|register|rsvp)(?!\p{L})|(?<!\p{L})(?:intrare(?:a)?\s+(?:este\s+)?liber[aă]|free\s+(?:entry|admission)|pe\s+hart[aă]|on\s+(?:the\s+)?map|bilete|tickets|rezerv[aă]\p{L}*|book\s+now)(?!\p{L})/iu;

/** What the page itself says may stand beside its day: who signs it and its section */
interface LineOfPage { signers: string[]; sections: string[] }

/** The text of a list or a table, its entries apart */
const spaced = (node: Node): string => node.childNodes.length ? Array.from(node.childNodes).map(spaced).join(" ") : node.textContent ?? "";

/** The given texts as a pattern of whole words */
function wordsOf(texts: string[]): RegExp | undefined {
  const list = [...new Set(texts.map(clean).filter(text => text.length > 1))].sort((a, b) => b.length - a.length)
    .map(text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return list.length ? new RegExp(`(?<!\\p{L})(?:${list.join("|")})(?!\\p{L})`, "giu") : undefined;
}

/**
 * May a date in the page be the day it came out? Only when its line holds
 * nothing else than what newspapers write there: "14 februarie 2026, ora 18:00,
 * Sala Mare" and "Premiera: 14 februarie 2026" speak of something else. The
 * words are judged, not the class or the address of their link.
 */
function mayBePublication(el: Element, line: LineOfPage): boolean {
  if (el.closest('[itemprop="startDate"], [itemprop="endDate"], [itemtype*="Event"]')) return false;
  for (let up: Element | null = el; up && up.tagName !== "BODY"; up = up.parentElement) {
    if ((up.getAttribute("class") ?? "").split(/\s+/).some(c => EVENT_CLASS.test(c))) return false;
  }
  const day = dateOf(el);
  const hourOf = (e: Element) => e.getAttribute("datetime")?.match(/T(\d\d:?\d\d)/)?.[1].replace(":", "") ?? "";
  const hours = new Set([hourOf(el)]);
  const textOf = (node: Node): string => {
    const e = node.nodeType === 1 ? node as Element : null;
    if (!e) return node.textContent ?? "";
    if (e.tagName === "TIME") {
      // The second <time> WordPress writes, "updated" by the standard of its markup
      if (e.getAttribute("class")?.trim() === "updated" || e.getAttribute("itemprop") === "dateModified") return " ";
      if (dateOf(e) === day) {
        hours.add(hourOf(e));
        // The same day again is no news, the words beside it are
        return ` ${clean(e.textContent).replace(WRITTEN_DAY_IN, " ").replace(DAY_AND_MONTH, m => isDayAndMonth(m) ? " " : m)} `;
      }
    }
    return ` ${Array.from(e.childNodes).map(textOf).join("")} `;
  };
  // The element itself may hold more than the date; <time> may also say "acum 2 zile" or leave the year out
  const text = clean(el.textContent);
  let own = text.split(WRITTEN_DAY_IN);
  if (/^TIME$/i.test(el.tagName) && own.length === 1) {
    const short = [...text.matchAll(DAY_AND_MONTH)].find(m => isDayAndMonth(m[0]));
    if (short) own = [text.slice(0, short.index), text.slice(short.index! + short[0].length)];
    else if (!text || TIME_AGO.test(text)) own = [];
    else return false;
  }
  let lead = own[0] ?? "", trail = own.length > 2 ? text : own[1] ?? "";
  // The line goes on outside a <strong>, a <span> or a link around the date
  let box = el;
  const around = { previousSibling: [] as string[], nextSibling: [] as string[] };
  const walk = (step: "previousSibling" | "nextSibling"): Node | null => {
    for (let at: Element = el; ; at = at.parentElement!) {
      let node = at[step];
      for (; node && !BLOCK.test(node.nodeName); node = node[step]) around[step].push(textOf(node));
      box = at;
      if (node || !at.parentElement || at.parentElement.tagName === "BODY" || BLOCK.test(at.parentElement.nodeName)) return node;
    }
  };
  const before = walk("previousSibling"), beforeBox = box;
  const next = walk("nextSibling"), nextBox = box;
  // WordPress marks the day a post came out so, whatever its theme writes around it
  const posted = el.tagName === "TIME" && /(?:^|\s)entry-date(?:\s|$)/.test(el.className) && /(?:^|\s)published(?:\s|$)/.test(el.className);
  if (!posted) {
    lead = around.previousSibling.reverse().join("") + lead;
    trail += around.nextSibling.join("");
  }

  const [signers, sections] = [wordsOf(line.signers), wordsOf(line.sections)];
  const known = (words: string) => {
    let rest = clean(words).replace(AROUND, " ").replace(WEEKDAY, " ");
    if (sections) rest = rest.replace(sections, " ");
    const unsigned = signers ? rest.replace(signers, " ") : rest;
    return clean(unsigned === rest ? rest : unsigned.replace(SIGNED_BY, " ").replace(/(?<!\p{L})(?:on|pe|la)\s*$/iu, ""));
  };
  const empty = (words: string) => !/[\p{L}\p{N}]/u.test(words);
  lead = known(lead);
  // The day of a revision is told by its label elsewhere
  if (REVISION_BEFORE.test(lead)) return false;
  if (PUBLISHED_LABEL.test(lead)) return empty(lead.replace(PUBLISHED_LABEL, ""));
  // From one hour to another
  hours.delete("");
  if (hours.size > 1) return false;
  // "Data:" alone stands in announcements too
  if (!empty(lead)) return false;
  if (!empty(known(clean(trail).replace(REVISION, " ")).replace(HOUR, " "))) return false;

  // <dt>Când</dt><dd><time>, and "Ora 18:00, Sala Mare" in the line below
  const beside = (node: Node | null, other: Element | null | undefined, step: "previousSibling" | "nextSibling") => {
    while (node && !clean(node.textContent)) node = node[step];
    const neighbour = node ?? other;
    return neighbour && !/^H[1-6]$/.test(neighbour.nodeName) ? clean(spaced(neighbour)) : "";
  };
  const label = beside(before, beforeBox.parentElement?.previousElementSibling, "previousSibling");
  if (EVENT_LABEL.test(label) || /^(?:data|date)\s*[:\u2013-]?$/iu.test(label)) return false;
  const below = beside(next, nextBox.parentElement?.nextElementSibling, "nextSibling");
  return below.length > 120 || !OCCASION.test(below);
}

/** Right under the title, with no more than a subtitle between, or right above it */
function besideTitle(doc: Document, el: Element): boolean {
  const h1 = (ownArticle(doc) ?? doc).querySelector("h1") ?? doc.querySelector("h1");
  if (!h1 || h1.contains(el)) return true;
  const after = !!(h1.compareDocumentPosition(el) & 4);
  const range = doc.createRange();
  range.setStartAfter(after ? h1 : el);
  range.setEndBefore(after ? el : h1);
  return clean(range.toString()).length <= (after ? 400 : 200);
}

/** Publication date written into the body: declared, or beside the title. */
function bodyDate(doc: Document, line: LineOfPage): string {
  const events = new Set(jsonLdNodes(doc).filter(n => ldTypes(n).some(t => /Event$/.test(t)))
    .flatMap(n => [n.startDate, n.endDate]).map(d => isoDate(ldText(d))).filter(Boolean));
  const shownDate = (el: Element | null | undefined) => {
    const date = el && mayBePublication(el, line) ? dateOf(el) : "";
    return events.has(date) ? "" : date;
  };
  const declared = dateOf(doc.querySelector('[itemprop="datePublished"]'));
  if (declared) return declared;
  const first = ownArticle(doc)?.querySelector("time[datetime]");
  if (first && besideTitle(doc, first)) {
    const date = shownDate(first);
    if (date) return date;
  }
  let around = doc.querySelector("h1")?.parentElement;
  for (let up = 0; around && up < 3 && !/^(?:main|body)$/i.test(around.tagName); up++, around = around.parentElement) {
    const near = Array.from(around.querySelectorAll('time, .timestamp, .date, .published, [class*="publish-date" i], [class*="post-date" i], [class*="entry-date" i]'))
      .filter(el => clean(el.textContent).length <= 60 && besideTitle(doc, el)).map(shownDate).filter(Boolean);
    if (near.length) return near[0];
  }
  // Several dates are those of a list of news or events
  const times = Array.from(doc.querySelectorAll("time[datetime]"));
  const days = new Set(times.map(el => besideTitle(doc, el) ? shownDate(el) : ""));
  return days.size === 1 ? [...days][0] : "";
}

const REVISED = /(?:last\s+(?:updated|reviewed|modified|revised|edited)|(?:updated|reviewed|revised)\s+on|ultima\s+(?:actualizare|modificare)|(?:data\s+)?actualiz[aă]rii|actualizat[aă]?)(?:\s+(?:on|la|[iî]n|pe|date)(?=[\s:]))*\s*[:\-\u2013]?\s*(?=([^<>]{6,40}))/gi;

/** The text of the page without menus and sidebars */
function visibleText(doc: Document): string {
  const body = doc.body?.cloneNode(true) as HTMLElement | undefined;
  body?.querySelectorAll("script, style, noscript, template, aside, nav").forEach(el => el.remove());
  // Neighbouring blocks are not one word
  body?.querySelectorAll("p, div, section, article, header, footer, main, h1, h2, h3, h4, h5, h6, li, dt, dd, td, th, br, time")
    .forEach(el => { el.before(" "); el.after(" "); });
  return clean(body?.textContent);
}

// Labels begin with a capital: "the order was published on …" speaks of something else
const UPDATED = /(?<!\p{L})(?:U(?:pdated|PDATED)|R(?:eviewed|EVIEWED|evised|EVISED)|M(?:odificat[aă]?|ODIFICAT[AĂ]?))(?:\s+(?:on|la|[iî]n|pe|date)(?=[\s:]))*\s*[:\-\u2013]?\s*(?=([^<>]{6,40}))/gu;
const PUBLISHED = /(?<!\p{L})(?:P(?:ublicat[aă]?|UBLICAT[AĂ]?|ublished|UBLISHED|osted|OSTED)|D(?:ata\s+public[aă]rii|ATA\s+PUBLIC[AĂ]RII|ate\s+of\s+publication)|First\s+published)(?:\s+(?:on|la|[iî]n|pe|data|de|date)(?=[\s:]))*\s*[:\-\u2013]?\s*(?=([^<>]{6,40}))/gu;

/** "Last reviewed: 3 February 2026" in the text of the page */
function labelledDate(text: string, label: RegExp): string {
  return labelledDates(text, label)[0] ?? "";
}

/** The same from labels that lists of news bear as well: several days are those of their entries */
function onlyLabelledDate(text: string, label: RegExp): string {
  const dates = new Set(labelledDates(text, label));
  return dates.size === 1 ? [...dates][0] : "";
}

function labelledDates(text: string, label: RegExp): string[] {
  const dates: string[] = [];
  for (const m of text.matchAll(label)) {
    // "Publicat la 5 mai 2015 \u00een Monitorul Oficial": a law, not the page
    if (/^[^,;.]{0,24}\d{4}\s+(?:[i\u00ee]n|in)\s/iu.test(m[1])) continue;
    // Only a date that follows at once
    const date = /^(?:\p{L}+,?\s+)?\d|^\p{L}{3,12}\.?\s+\d/u.test(m[1]) ? isoDate(m[1]) : "";
    if (date.length > 4) dates.push(date);
  }
  return dates;
}

/** JSON-LD types of a text written once, as against a page kept up to date */
const WRITTEN_ONCE = /News|Blog|Scholarly|SocialMedia|Opinion/;
const YEAR_MS = 365 * 864e5;

/**
 * The day a news story or a post came out; for a page its site keeps up to
 * date (guidance, a fact sheet, a presentation), the day of its last revision.
 */
function pageDate(doc: Document, ld: LdNode | undefined, people: Record<string, string>[], front: boolean): string {
  const signed = people.length > 0;
  const line: LineOfPage = {
    signers: people.flatMap(c => [`${c.firstName ?? ""} ${c.lastName}`, `${c.lastName} ${c.firstName ?? ""}`]),
    sections: [metaContent(doc, "article:section"), ...([] as unknown[]).concat(ld?.articleSection ?? []).map(ldText)],
  };
  const text = visibleText(doc);
  const days = daysIn(text);
  const first = (values: unknown[]) => {
    for (const value of values) {
      const date = ([] as unknown[]).concat(value ?? []).map(v => dayShown(ldText(v), days)).find(Boolean);
      if (date) return date;
    }
    return "";
  };
  const tag = (...names: string[]) => names.map(name => metaContent(doc, name));
  const published = first([
    ...tag("citation_publication_date", "citation_date", "dc.date", "dc.date.issued", "dcterms.issued", "article:published_time",
      "date", "datePublished", "pubdate", "publish-date", "parsely-pub-date", "cXenseParse:publishtime", "cXenseParse:recs:publishtime"),
    ld?.datePublished, bodyDate(doc, line), front ? "" : onlyLabelledDate(text, PUBLISHED), ld?.dateCreated, ...tag("dcterms.created", "dc.date.created")]);
  const revised = first([ld?.lastReviewed,
    ...tag("dcterms.modified", "dc.date.modified", "article:modified_time", "og:updated_time", "last-modified"),
    ld?.dateModified, labelledDate(text, REVISED), front ? "" : onlyLabelledDate(text, UPDATED)]);
  if (!published || !revised || revised <= published) return published || revised;
  if (signed || (ld && ldTypes(ld).some(t => WRITTEN_ONCE.test(t)))) return published;
  const article = /article/i.test(metaContent(doc, "og:type"));
  return article && Date.parse(revised) - Date.parse(published) < YEAR_MS ? published : revised;
}

function hostName(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

const languageOf = (doc: Document, other = "") =>
  (doc.documentElement?.getAttribute("lang") || other).split(/[,;\s]/)[0].replace("_", "-");

const FRONT_PAGE = /^https?:\/\/[^/?#]+\/?(?:[?#]|$)/i;

/** What a site calls itself on its own front page */
interface HomeName {
  site: string;
  /** Who publishes the site, as far as it says so */
  org: string;
  /** The name of the site, when it is surely that of whoever keeps it */
  owner?: string;
  /** The name of the site as its markup declares it */
  declared?: string;
  language?: string;
}

/** "\u00a9 Council of Europe 2026", when the address bears the name out */
function ownerInFooter(doc: Document, host: string): string {
  for (const el of Array.from(doc.querySelectorAll('footer, [class*="footer" i], [id*="footer" i], [class*="copyright" i]')).slice(0, 20)) {
    const m = clean(el.textContent).match(/(?:\u00a9|\bcopyright\b)(?:\s*(?:\u00a9|copyright|\(c\)|\d{4}(?:\s*[-\u2013]\s*\d{4})?|by|,))*\s*(\p{Lu}[\p{L}'\u2019& -]{4,70}?)(?=\s*(?:\d|[.,|\u00a9\u2022\u00b7-]\s|$|all rights|toate drepturile))/iu);
    const owner = nameOrNothing(m?.[1], host);
    if (owner.includes(" ") && namesHost(owner, host)) return owner;
  }
  return "";
}

const CREDIT = /(?:web\s?design|web\s?development|(?<!\p{L})(?:web|site|website|design|dezvoltare|development|pagin|portal)\p{L}*(?:\s+(?!con[tț]inut|content|text|scris|written|autor|author)(?:\p{L}+|&)){0,4}\s+(?:by|de(?:\s+c[aă]tre)?)|(?:site|website|pagin[aă]|portal)\s+(?:\p{L}+\s+)?(?:by|de)|(?:realizat|dezvoltat|creat|implementat|proiectat|[iî]ntre[tț]inut|design|designed|developed|built|made|created|powered|maintained)\p{L}*(?:\s+(?:[sș]i|and|&)\s+\p{L}+)?\s+(?:by|de(?:\s+c[aă]tre)?))\s*:?\s*$/iu;

/** "Articol realizat de …", "Written and created by …": whoever made the piece, not the site */
const PIECE = /(?<!\p{L})(?:material|articol|text|reportaj|interviu|documentar|emisiun|[sș]tire|anchet|foto|video|grafic|ghid|article|story|report|interview|photo|guide|written|scris)\p{L}*\s+(?:(?:[sș]i|and|&|a fost|este|was)\s+)?$/iu;

/** "Website by …" in the footer of the site names the firm that built it; some put it in the author tag as well */
function builtTheSite(doc: Document, name: string): boolean {
  const wanted = name.toLowerCase();
  if (wanted.length < 3) return false;
  if (bylineCreators(doc).some(c => (c.name ?? [c.firstName, c.lastName].filter(Boolean).join(" ")).toLowerCase() === wanted)) return false;
  return Array.from(doc.querySelectorAll('footer, [class*="footer" i], [id*="footer" i], [class*="copyright" i], [class*="credit" i]'))
    // The end of an article is signed by its author
    .filter(el => !el.closest('article, :is(div, section, footer, p, aside):is([class*="article" i], [class*="post-" i], [class*="entry" i], [class*="story" i])'))
    .slice(0, 20)
    .some(el => {
      const text = clean(el.textContent);
      for (let at = text.toLowerCase().indexOf(wanted); at >= 0; at = text.toLowerCase().indexOf(wanted, at + 1)) {
        const before = text.slice(Math.max(0, at - 80), at);
        const credit = before.match(CREDIT);
        if (credit && !PIECE.test(before.slice(0, credit.index))) return true;
      }
      return false;
    });
}

/** The names the page gives for its site and for who publishes it; empty when it gives none. */
function declaredNames(doc: Document, nodes: LdNode[], ld: LdNode | undefined, url: string): HomeName {
  const host = hostName(url);
  const front = FRONT_PAGE.test(url);
  const name = (value: unknown) => nameOrNothing(ldText(value), host);
  const website = nodes.find(n => ldTypes(n).includes("WebSite"));
  const headings = [clean(doc.querySelector("title")?.textContent), metaContent(doc, "og:title"),
    clean(doc.querySelector("h1")?.textContent)];
  const organisations = nodes.filter(n => ldTypes(n).some(t => ORGANIZATION.test(t)));
  const org = name(metaContent(doc, "dc.publisher", "dcterms.publisher", "citation_publisher"))
    || name(ld?.publisher) || name(website?.publisher)
    || name(organisations.find(n => namesHost(ldText(n.name), host)) ?? (organisations.length === 1 ? organisations[0] : undefined))
    || name(metaContent(doc, "contactorganization", "organization"))
    || ownerInFooter(doc, host);
  // Some sites put the title of the page here as well
  const application = metaContent(doc, "application-name");
  const heading = plain(headings[2]);
  const declared = name(metaContent(doc, "og:site_name"))
    || (heading && plain(application).includes(heading) ? "" : name(application))
    || (ld?.isPartOf?.name && plain(ldText(ld.isPartOf)) !== heading && !ldTypes(ld.isPartOf).includes("WebPage") ? name(ld.isPartOf) : "")
    || (ld?.isPartOf ? "" : name(ld?.publisher))
    || name(website?.name) || name(website?.alternateName);
  const site = declared
    // "Flu - NHS": the end of the tab title, when the address bears it out
    || [...titleParts(headings[0]).slice(front ? 0 : 1), headings[0].match(/\(([^()]{4,80})\)$/)?.[1] ?? ""].reverse()
      .map(part => nameOrNothing(part, host)).find(part => part && (front ? surelyOwner(part, host) : plain(part) !== heading && likelySite(part, host)))
    || "";
  const owner = declared || (site && surelyOwner(site, host) ? site : "");
  return { site: recase(site, headings), org: recase(org, headings), owner: recase(owner, headings), declared: recase(declared, headings) };
}

const HOME_KEPT_MS = 10 * 60_000;
const homeNames = new Map<string, { at: number; name: Promise<HomeName | undefined> }>();

/** The name of the site from its front page, asked when the page itself gives none; once for the links of a list. */
function homeName(url: string): Promise<HomeName | undefined> {
  const { origin } = new URL(url);
  const known = homeNames.get(origin);
  if (known && Date.now() - known.at < HOME_KEPT_MS) return known.name;
  if (homeNames.size >= 50) homeNames.clear();
  const name = readHomeName(url);
  homeNames.set(origin, { at: Date.now(), name });
  // No answer is asked for again next time
  void name.then(found => { if (!found && homeNames.get(origin)?.name === name) homeNames.delete(origin); });
  return name;
}

async function readHomeName(url: string): Promise<HomeName | undefined> {
  try {
    const home = new URL("/", url).href;
    const page = await fetchPage(home, HOME_TIMEOUT_MS);
    if (!page || page.pdf || hostName(page.finalUrl) !== hostName(url)) return undefined;
    const doc = new DOMParser().parseFromString(page.html, "text/html");
    const nodes = jsonLdNodes(doc);
    const names = declaredNames(doc, nodes, undefined, home);
    const host = hostName(home);
    const site = (names.declared && nameOfFront(names.declared, host, true)) || nameOfFront(clean(doc.querySelector("title")?.textContent), host);
    return { site, org: names.org, language: languageOf(doc) };
  } catch (err) {
    Zotero.log("[InstantCite] The site's name was not found for " + url + ": " + err);
    return undefined;
  }
}

export interface PageDescription {
  record: Record<string, any>;
  /** The page names neither its site nor its publisher: the front page may */
  unnamed: boolean;
}

/**
 * Record for a page no translator recognised, from everything the page
 * declares and shows: meta tags, JSON-LD, the heading, byline and date in the
 * body, the site name, and today's date as the access date. A page nobody
 * signs is by the organisation that publishes it.
 */
export function describePage(doc: Document, url: string, home?: HomeName): PageDescription {
  const ld = jsonLdWork(doc);
  const host = hostName(url);
  const own = declaredNames(doc, jsonLdNodes(doc), ld, url);
  const isFrontPage = FRONT_PAGE.test(url);
  const site = own.site || home?.site || (isFrontPage ? own.org : "");
  const names = [own.site, own.org, home?.site ?? "", home?.org ?? ""].filter(Boolean);

  const heading = clean(doc.querySelector("h1")?.textContent);
  const tab = clean(doc.querySelector("title")?.textContent);
  const raw = [metaContent(doc, "citation_title", "dc.title", "og:title", "twitter:title"),
    ldText(ld?.headline), ldText(ld?.name), ...(isFrontPage ? [tab, heading] : [heading, tab])].filter(Boolean);
  const titles = raw.map(t => bareTitle(t, names, host, heading)).filter(Boolean);
  // The first heading of a front page is often that of the latest news
  const ofSite = (t: string) => namesHost(t, host) || (site && plain(t).includes(plain(site)));
  // Some sites put their own name in the title of every page
  const isName = (t: string) => names.some(n => plain(n) === plain(t));
  const title = (isFrontPage && site ? titles.find(t => !isHomeTitle(t) && ofSite(t)) ?? site : titles.find(t => !isHomeTitle(t) && !isName(t)) ?? titles.find(t => !isHomeTitle(t))) ?? "";

  let creators: Record<string, string>[] = [];
  const readers = [
    () => citationAuthors(doc, ld),
    () => ldCreators(ld?.author ?? ld?.creator),
    () => splitAuthorText(metaContent(doc, "author", "dc.creator", "article:author", "parsely-author", "sailthru.author",
      "cXenseParse:author")).map(splitName),
    () => isFrontPage ? [] : bylineCreators(doc),
  ];
  for (const read of readers) {
    creators = cleanCreators(dedupeCreators(read()), names)
      .filter(c => !builtTheSite(doc, c.name ?? [c.firstName, c.lastName].filter(Boolean).join(" ")));
    // Whoever is named on the front page of an institution made the site; a personal one bears the name
    if (isFrontPage) creators = creators.filter(c => !c.lastName || plain(title + site).includes(plain(c.lastName)));
    if (creators.length) break;
  }
  const signed = creators.some(c => c.lastName);
  const declared = own.org || (own.owner && namesHost(own.owner, host) ? own.owner : "") || home?.org || home?.site || own.owner || "";
  const acronym = creators.length === 0 && /^\p{Lu}{2,8}$/u.test(declared);
  const publisher = (acronym && [home?.org, home?.site].find(n => n && spellsOut(declared, n))) || declared;
  if (creators.length === 0 && publisher) creators = [{ name: publisher, creatorType: "author" }];

  const language = languageOf(doc, ldText(ld?.inLanguage));
  return {
    record: {
      itemType: "webpage",
      title: title || titles[0] || url,
      websiteTitle: site || host,
      creators,
      date: pageDate(doc, ld, creators.filter(c => c.lastName), isFrontPage),
      abstractNote: cleanAbstract(metaContent(doc, "description", "og:description", "dc.description") || ldText(ld?.description)),
      language,
      url: withoutTracking(url),
      accessDate: "CURRENT_TIMESTAMP",
    },
    unnamed: !isFrontPage && (!own.site || acronym || (!signed && !own.org && !namesHost(own.site, host))),
  };
}

export function webpageFromMeta(doc: Document, url: string): Record<string, any> {
  return describePage(doc, url).record;
}

const BLOG_ADDRESS = /^https?:\/\/(?:[^/]*\bblogs?\b|[^/]+\/(?:[^/]+\/)?blogs?\/|[^/]*\b(?:wordpress|blogspot|substack|medium)\.com)/i;

/**
 * The generic translator takes every WordPress site, ministries and
 * newspapers among them, for a blog, and copies tags as they stand. What the
 * page says read with care comes first; the translator fills what is missing.
 */
export function ordinaryPage(item: Record<string, any>, fromPage: Record<string, any>, doc: Document): Record<string, any> {
  const ld = jsonLdWork(doc);
  const blog = item.itemType === "blogPost"
    && (BLOG_ADDRESS.test(fromPage.url) || /\bblog\b/i.test(fromPage.websiteTitle) || (!!ld && ldTypes(ld).includes("BlogPosting")));
  const { websiteTitle, ...rest } = fromPage;
  const record: Record<string, any> = blog ? { ...rest, itemType: "blogPost", blogTitle: websiteTitle } : { ...fromPage };
  // Not the date: the translator takes the first one on the page, be it of an event announced there
  for (const field of ["abstractNote", "language", "rights", "tags", "attachments"]) {
    if (!record[field]?.length && item[field]?.length) record[field] = item[field];
  }
  if (!record.creators.length) {
    record.creators = cleanCreators(item.creators ?? [], [websiteTitle])
      .filter(c => !builtTheSite(doc, c.name ?? [c.firstName, c.lastName].filter(Boolean).join(" ")));
  }
  return record;
}

// ---------------------------------------------------------------------------
// PDF files

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** What a PDF says of itself in its XMP packet or, in plain letters, in its information dictionary. */
export function pdfDetails(text: string): { title: string; date: string; doi: string; language: string } {
  // Pictures inside the file have packets of their own; the file's names the program that wrote the PDF
  const packets = text.match(/<rdf:RDF[\s\S]*?<\/rdf:RDF>/g) ?? [];
  const xmp = packets.filter(p => /pdf:Producer/.test(p)).pop() ?? (packets.length === 1 ? packets[0] : "");
  const unescape = (s: string) => clean(s.replace(/<[^>]+>/g, " ")
    .replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (all, dec, hex, name) =>
      dec ? String.fromCodePoint(+dec) : hex ? String.fromCodePoint(parseInt(hex, 16)) : ENTITIES[name] ?? all));
  const tag = (name: string) => unescape(xmp.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1]
    ?? xmp.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1] ?? "");
  const plainInfo = (key: string) => clean(text.match(new RegExp(`/${key}\\s*\\(((?:[^()\\\\]|\\\\[()\\\\])*)\\)`))?.[1]?.replace(/\\(.)/g, "$1"));
  const usable = (s: string) => {
    const title = s.replace(/^Microsoft (?:Word|PowerPoint|Excel)\s*-\s*/i, "");
    return title.length < 4 || title.length > 300 || /\ufffd|^(?:untitled|slide \d+|powerpoint presentation|document\d*|presentation\d*|layout \d+)$/i.test(title)
      || /\.(?:docx?|pdf|indd|qxd|pptx?|xlsx?|rtf|cdr|ai)$/i.test(title) || !/\p{L}{3}/u.test(title) ? "" : title;
  };
  const day = (name: string, key: string) => isoDate(tag(name))
    || isoDate(plainInfo(key).match(/^D:(\d{4})(\d\d)?(\d\d)?/)?.slice(1).filter(Boolean).join("-"));
  const created = day("xmp:CreateDate", "CreationDate");
  const saved = day("xmp:ModifyDate", "ModDate");
  return {
    title: usable(tag("dc:title")) || usable(plainInfo("Title")),
    // A file made from an old one keeps the day of the old one: then neither is the day of this text
    date: created && (!saved || saved.slice(0, 4) === created.slice(0, 4)) ? created : "",
    language: text.match(/\/Lang\s*\(([a-z]{2}(?:-[A-Z]{2})?)\)/)?.[1] ?? "",
    doi: normalizeDoi((tag("prism:doi") || tag("dc:identifier")).replace(/^doi:\s*/i, "")),
  };
}

/** A report or a guideline put online as a file: its own details, the address and the site's name. */
async function pdfResponse(page: LoadedPage, gate: PageGate, start: number): Promise<SearchResponse> {
  const details = pdfDetails(page.html);
  const answer = (result: PaperResult, notice?: string): SearchResponse =>
    ({ source: "Web", results: [result], totalCount: 1, searchTimeMs: Date.now() - start, notice });
  if (/^10\.\d{4,9}\//.test(details.doi) && gate.allows("CrossRef")) {
    const canonical = await canonicalRecord({ DOI: details.doi });
    if (canonical) return answer(canonical);
  }
  const record = webpageFromURL(page.finalUrl);
  const home = await homeName(page.finalUrl);
  if (details.title) record.title = details.title;
  if (details.date) record.date = details.date;
  // Without it styles write names of sites with the capitals of English titles
  const language = details.language || home?.language;
  if (language) record.language = language;
  if (home?.site) record.websiteTitle = home.site;
  const publisher = home?.org || home?.site;
  if (publisher) record.creators = [{ name: publisher, creatorType: "author" }];
  return answer(paperFromTranslatorItem(record, page.finalUrl), PDF_NOTICE);
}

/**
 * Authors from citation_author tags. Without a comma a tag gives no order
 * (ResearchGate writes "Hostiuc Sorin"), so JSON-LD's Person entries win
 * when they name as many people.
 */
function citationAuthors(doc: Document, ld: Record<string, any> | undefined): Record<string, string>[] {
  const tagged = Array.from(doc.querySelectorAll('meta[name="citation_author" i], meta[property="citation_author" i]'))
    .map(el => clean(el.getAttribute("content")))
    .filter(Boolean);
  if (tagged.length > 0 && tagged.every(name => !name.includes(","))) {
    const fromLd = ldCreators(ld?.author ?? ld?.creator).map(({ declared: _, ...c }) => c);
    if (fromLd.length === tagged.length) return fromLd;
  }
  return namesOfTags(tagged);
}

/**
 * The work as the page declares it in Google Scholar (citation_*) tags, which
 * name the article rather than the page showing it. Only fields present.
 */
export function citationTags(doc: Document): Record<string, any> {
  const tags: Record<string, any> = {};
  const set = (field: string, value: string) => {
    if (value) tags[field] = value;
  };
  set("title", clean(metaContent(doc, "citation_title")));
  const creators = dedupeCreators(citationAuthors(doc, jsonLdWork(doc)));
  if (creators.length > 0) tags.creators = creators;
  set("date", metaContent(doc, "citation_publication_date", "citation_date", "citation_cover_date")
    .replace(/\//g, "-").replace(/T.*$/, ""));
  set("publicationTitle", clean(metaContent(doc, "citation_journal_title")));
  set("journalAbbreviation", clean(metaContent(doc, "citation_journal_abbrev")));
  set("volume", metaContent(doc, "citation_volume"));
  set("issue", metaContent(doc, "citation_issue"));
  const first = metaContent(doc, "citation_firstpage");
  const last = metaContent(doc, "citation_lastpage");
  set("pages", first && last && last !== first ? `${first}-${last}` : first);
  set("ISSN", metaContent(doc, "citation_issn"));
  set("publisher", clean(metaContent(doc, "citation_publisher")));
  set("DOI", normalizeDoi(metaContent(doc, "citation_doi")));
  return tags;
}

/** Journal fields only fit a journal article; the rest fit every item type. */
const JOURNAL_FIELDS = new Set(["publicationTitle", "journalAbbreviation", "volume", "issue", "pages", "ISSN", "DOI"]);

/** The page's declared citation wins over what the generic translator guessed. */
export function applyCitationTags(item: Record<string, any>, tags: Record<string, any>): void {
  for (const [field, value] of Object.entries(tags)) {
    if (JOURNAL_FIELDS.has(field) && item.itemType !== "journalArticle") continue;
    if (field === "publisher" && !["book", "bookSection", "report"].includes(item.itemType)) continue;
    item[field] = value;
  }
}

/** File-type labels some sites put before the title: "(PDF) Title". */
function stripFileLabel(title: string): string {
  return title.replace(/^\((?:PDF|DOCX?|PPTX?)\)\s*/i, "");
}

function dedupeCreators(creators: Record<string, string>[]): Record<string, string>[] {
  const seen = new Set<string>();
  return creators.filter(c => {
    const key = (c.name ?? `${c.firstName} ${c.lastName}`).toLowerCase();
    if (!key.trim() || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Last resort when the site shows nothing to scripts or browsers: the link
 * itself, with a title read from its last path segment, the site and today's
 * access date. The result says it should be checked.
 */
export function webpageFromURL(url: string): Record<string, any> {
  const site = hostName(url);
  let title = "";
  try {
    const segments = new URL(url).pathname.split("/").map(s => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
    const last = segments.reverse().filter(s => /[a-z]{3,}/i.test(s));
    const slug = last.find(s => /[-_ ]/.test(s)) ?? last[0] ?? "";
    const words = slug.replace(/\.[a-z0-9]{2,5}$/i, "").split(/[-_ ]+/).filter(w => w && !/^\d{5,}$/.test(w));
    if (words.length >= 2 || words[0]?.length >= 4) title = words.join(" ").replace(/^./, c => c.toUpperCase());
  } catch {
    // not a parseable link; fall back to the site
  }
  return {
    itemType: "webpage",
    title: title || site || url,
    websiteTitle: site,
    creators: [],
    url: withoutTracking(url),
    accessDate: "CURRENT_TIMESTAMP",
  };
}

/** Where each item type keeps the site or publication name. */
const SITE_FIELD: Record<string, string> = {
  webpage: "websiteTitle",
  blogPost: "blogTitle",
  forumPost: "forumTitle",
  newspaperArticle: "publicationTitle",
  magazineArticle: "publicationTitle",
};

/**
 * Translators sometimes return a web-type item with gaps (no author, no date)
 * that the page itself fills; fill only what is missing, never overwrite.
 */
export function fillThinItem(item: Record<string, any>, fromPage: Record<string, any>): void {
  const siteField = SITE_FIELD[item.itemType];
  if (!siteField) return;
  if (!clean(item.title)) item.title = fromPage.title;
  item.creators = cleanCreators(item.creators ?? [], [item[siteField], fromPage.websiteTitle].filter(Boolean));
  if (item.date) item.date = isoDate(item.date) || item.date;
  if (!(item.creators ?? []).some((c: any) => c && (c.lastName || c.firstName || c.name))) {
    item.creators = fromPage.creators;
  }
  if (!clean(item.date) && fromPage.date) item.date = fromPage.date;
  if (!clean(item[siteField]) && fromPage.websiteTitle) item[siteField] = fromPage.websiteTitle;
  if (!clean(item.abstractNote) && fromPage.abstractNote) item.abstractNote = fromPage.abstractNote;
  if (!clean(item.language) && fromPage.language) item.language = fromPage.language;
  if (!item.url) item.url = fromPage.url;
  if (!item.accessDate) item.accessDate = "CURRENT_TIMESTAMP";
}

function splitName(written: string): Record<string, string> {
  const name = withoutDegrees(written) || written;
  if (name.includes(",")) {
    const [lastName, firstName] = name.split(/\s*,\s*/, 2);
    return { lastName, firstName, creatorType: "author" };
  }
  const parts = name.split(/\s+/);
  if (parts.length === 1) return { name, creatorType: "author" };
  return { lastName: parts.pop()!, firstName: parts.join(" "), creatorType: "author" };
}

/**
 * Translator JSON → the API JSON Item#fromJSON takes, as Zotero's own item
 * saver does it: no attachments or notes, single-field creators as `name`,
 * tags as objects, the access-date placeholder resolved.
 */
export function translatorItemForSaving(item: Record<string, any>, now = new Date()): Record<string, any> {
  const json: Record<string, any> = { ...item };
  for (const field of ["attachments", "notes", "seeAlso", "id", "itemID", "key", "version",
    "dateAdded", "dateModified", "path", "complete"]) {
    delete json[field];
  }
  json.creators = (item.creators ?? [])
    .filter((c: any) => c && (c.lastName || c.firstName || c.name))
    .map((c: any) => (c.name || c.fieldMode == 1)
      ? { name: String(c.name ?? c.lastName).trim(), creatorType: c.creatorType || "author" }
      : { firstName: String(c.firstName ?? "").trim(), lastName: String(c.lastName ?? "").trim(),
        creatorType: c.creatorType || "author" });
  json.tags = (item.tags ?? [])
    .map((t: any) => (typeof t === "string" ? { tag: t } : t))
    .filter((t: any) => t?.tag && String(t.tag).trim())
    .map((t: any) => ({ tag: String(t.tag).trim(), type: 1 }));
  if (json.accessDate === "CURRENT_TIMESTAMP" || (json.url && !json.accessDate)) {
    json.accessDate = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  return json;
}

function doiFromExtra(extra: string | undefined): string {
  const m = (extra ?? "").match(/^DOI:\s*(\S+)/im);
  return m ? normalizeDoi(m[1]) : "";
}

/** Translator JSON → the record the result list shows; the JSON rides along for saving. */
export function paperFromTranslatorItem(item: Record<string, any>, pageUrl: string): PaperResult {
  const authors: Author[] = (item.creators ?? [])
    .filter((c: any) => c && (c.lastName || c.firstName || c.name))
    .map((c: any) => {
      if (c.name || c.fieldMode == 1) {
        const name = String(c.name ?? c.lastName).trim();
        return { name, lastName: name, isCorporate: true, creatorType: c.creatorType };
      }
      const firstName = String(c.firstName ?? "").trim();
      const lastName = String(c.lastName ?? "").trim();
      return { name: [firstName, lastName].filter(Boolean).join(" "), firstName, lastName, creatorType: c.creatorType };
    });
  const year = parseInt(String(item.date ?? "").match(/\b(1[5-9]\d\d|20\d\d)\b/)?.[1] ?? "0", 10);
  const doi = normalizeDoi(item.DOI) || doiFromExtra(item.extra);
  const pdf = (item.attachments ?? []).find((a: any) => /pdf/i.test(a?.mimeType ?? "") && a.url);
  const url = item.url || pageUrl;

  return {
    id: "web:" + (doi || url),
    title: String(item.title ?? url).trim(),
    authors,
    year,
    journal: item.publicationTitle || item.bookTitle || item.websiteTitle || item.blogTitle ||
      item.forumTitle || item.proceedingsTitle || item.university || undefined,
    journalAbbreviation: item.journalAbbreviation || undefined,
    issn: item.ISSN || undefined,
    volume: item.volume || undefined,
    issue: item.issue || undefined,
    pages: item.pages || undefined,
    publisher: item.publisher || undefined,
    place: item.place || undefined,
    doi: doi || undefined,
    isbn: item.ISBN ? String(item.ISBN).split(/\s+/)[0].replace(/-/g, "") : undefined,
    abstract: item.abstractNote || undefined,
    isOpenAccess: false,
    pdfUrl: pdf?.url,
    sources: ["Web"],
    itemType: item.itemType,
    url,
    zoteroJSON: item,
  };
}
