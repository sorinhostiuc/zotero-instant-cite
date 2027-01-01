import { clearCache, getCached, putCached } from "./cache";

const USER_AGENT = "ZoteroInstantCite/0.4 (mailto:sorin.hostiuc@umfcd.ro)";

function getDefaultTimeout(): number {
  // Read from preferences if available, otherwise fallback to 15s
  try {
    if (typeof Zotero !== "undefined" && Zotero.Prefs) {
      const secs = Zotero.Prefs.get("InstantCite.searchTimeout");
      if (typeof secs === "number" && secs >= 1 && secs <= 30) return secs * 1000;
    }
  } catch { /* ignore */ }
  return 15000;
}

/** What AbortSignal offers that is used here; the add-on's scope may lack the real one */
export interface CancelSignal {
  readonly aborted: boolean;
  addEventListener(type: "abort", listener: () => void): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

export function createCanceller(): { signal: CancelSignal; abort: () => void } {
  const listeners = new Set<() => void>();
  let aborted = false;
  return {
    signal: {
      get aborted() { return aborted; },
      addEventListener: (_type, listener) => { listeners.add(listener); },
      removeEventListener: (_type, listener) => { listeners.delete(listener); },
    },
    abort() {
      if (aborted) return;
      aborted = true;
      for (const listener of [...listeners]) listener();
      listeners.clear();
    },
  };
}

export class RequestCancelled extends Error {
  constructor() {
    super("Cancelled");
    this.name = "RequestCancelled";
  }
}

export interface FetchOptions {
  signal?: CancelSignal;
  headers?: Record<string, string>;
  /** Sent with POST; without it the request is a GET */
  body?: string;
  /** The cookie jar of Zotero.HTTP.newCookieContext */
  userContextId?: number;
}

/** The search a request belongs to, and what it asked for */
export interface RequestScope {
  signal?: CancelSignal;
  urls: string[];
}

let scope: RequestScope | undefined;

/**
 * Requests made by `run` before its first await belong to `inside`: the source
 * clients build their address and ask at once, without passing options on.
 */
export function inScope<T>(inside: RequestScope, run: () => T): T {
  const outer = scope;
  scope = inside;
  try {
    return run();
  } finally {
    scope = outer;
  }
}

/**
 * For a source that needs several requests for one answer: what stops them, and a place to keep the
 * answer as a whole. Call it before the first await of the source.
 */
export function wholeAnswer(key: string) {
  scope?.urls.push(key);
  return { signal: scope?.signal, cached: getCached(key), keep: (text: string) => putCached(key, text) };
}

/**
 * How each service is asked: requests at once, and at most `rate[0]` started in
 * any `rate[1]` ms. Their published limits, or less where none is published.
 */
interface Provider {
  concurrency: number;
  rate: [number, number];
}

const PROVIDERS: Record<string, Provider> = {
  "api.crossref.org": { concurrency: 3, rate: [3, 1000] },          // polite pool, queries
  "api.crossref.org/works/": { concurrency: 3, rate: [10, 1000] },  // polite pool, single records
  "eutils.ncbi.nlm.nih.gov": { concurrency: 3, rate: [3, 1000] },
  "www.ebi.ac.uk": { concurrency: 4, rate: [8, 1000] },
  "api.openalex.org": { concurrency: 4, rate: [10, 1000] },
  "openlibrary.org": { concurrency: 2, rate: [3, 1000] },
  "doaj.org": { concurrency: 2, rate: [2, 1000] },
  "www.loc.gov": { concurrency: 1, rate: [20, 60000] },
  "www.courtlistener.com": { concurrency: 1, rate: [5, 60000] },
  "publications.europa.eu": { concurrency: 2, rate: [5, 1000] },
  "hudoc.echr.coe.int": { concurrency: 2, rate: [5, 1000] },
  "legis.medleg.ro": { concurrency: 2, rate: [5, 1000] },
  "catalog.bcub.ro": { concurrency: 4, rate: [20, 1000] },          // up to four requests for one search
  "api.semanticscholar.org": { concurrency: 1, rate: [1, 1100] },
  "www.googleapis.com": { concurrency: 2, rate: [5, 1000] },
  "api.datacite.org": { concurrency: 3, rate: [5, 1000] },
  "api.openaire.eu": { concurrency: 1, rate: [2, 1000] },          // "one at a time", its terms say
};

/** A longer wait for a turn is not worth it: the source is reported instead */
const MAX_WAIT_MS = 5000;
/** This many failures in a row and a service is left alone for a while */
const BREAK_AFTER = 3;
const BREAK_MS = 30000;

interface Host {
  running: number;
  starts: number[];
  queue: Array<() => void>;
  failures: number;
  brokenUntil: number;
  pausedUntil: number;
}

const hosts = new Map<string, Host>();
const inFlight = new Set<() => void>();

/** Cancel what is running and forget what was answered: the add-on is stopping */
export function shutdownRequests(): void {
  for (const cancel of [...inFlight]) cancel();
  hosts.clear();
  clearCache();
}

function providerOf(url: string): [string, Provider] | undefined {
  const match = url.match(/^https?:\/\/([^/?#]+)(\/works\/)?/);
  if (!match) return undefined;
  const key = match[2] && PROVIDERS[match[1] + match[2]] ? match[1] + match[2] : match[1];
  return PROVIDERS[key] ? [key, PROVIDERS[key]] : undefined;
}

const sleep = (ms: number, signal?: CancelSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(new RequestCancelled());
  const abort = () => { clearTimeout(timer); reject(new RequestCancelled()); };
  const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
  signal?.addEventListener("abort", abort);
});

/** Wait for a turn at the service; returns what gives the turn back */
async function turn(url: string, signal?: CancelSignal): Promise<{ host: Host; release: () => void } | undefined> {
  const found = providerOf(url);
  if (!found) return undefined;
  const [key, { concurrency, rate: [count, window] }] = found;
  let host = hosts.get(key);
  if (!host) hosts.set(key, host = { running: 0, starts: [], queue: [], failures: 0, brokenUntil: 0, pausedUntil: 0 });
  const h = host;
  const refuse = () => {
    const name = key.split("/")[0];
    if (h.brokenUntil > Date.now()) throw new Error(`${name} skipped after repeated failures`);
    if (h.pausedUntil - Date.now() > MAX_WAIT_MS) throw new Error(`HTTP 429: rate limit of ${name} reached`);
  };

  refuse();
  while (h.running >= concurrency) {
    await new Promise<void>((resolve, reject) => {
      const go = () => { signal?.removeEventListener("abort", abort); resolve(); };
      const abort = () => {
        const at = h.queue.indexOf(go);
        if (at >= 0) h.queue.splice(at, 1);
        reject(new RequestCancelled());
      };
      h.queue.push(go);
      signal?.addEventListener("abort", abort);
    });
  }
  h.running++;
  const release = () => {
    h.running--;
    h.queue.shift()?.();
  };
  try {
    for (;;) {
      if (signal?.aborted) throw new RequestCancelled();
      refuse();
      const now = Date.now();
      h.starts = h.starts.filter(t => t > now - window);
      const wait = Math.max(h.pausedUntil - now, h.starts.length < count ? 0 : h.starts[0] + window - now);
      if (wait <= 0) break;
      if (wait > MAX_WAIT_MS) throw new Error(`HTTP 429: rate limit of ${key.split("/")[0]} reached`);
      await sleep(wait, signal);
    }
  } catch (e) {
    release();
    throw e;
  }
  h.starts.push(Date.now());
  return { host: h, release };
}

/** A service that does not answer counts against it; an answer such as 404 does not */
function note(host: Host, error?: { message: string; retryAfter?: number }) {
  const message = error?.message ?? "";
  if (/(?:HTTP|status code) (?:5\d\d|0)\b|timed? ?out|network error/i.test(message)) {
    if (++host.failures >= BREAK_AFTER) host.brokenUntil = Date.now() + BREAK_MS;
    return;
  }
  host.failures = 0;
  host.brokenUntil = 0;
  if (error?.retryAfter) host.pausedUntil = Date.now() + Math.min(error.retryAfter, 60) * 1000;
}

export async function fetchJSON<T>(url: string, timeoutMs = getDefaultTimeout(), options: FetchOptions = {}): Promise<T> {
  return fetchParsed(url, timeoutMs, options, text => {
    try {
      return JSON.parse(text) as T;
    } catch (e) {
      throw new Error(`JSON parse failed for ${redactSecrets(url).slice(0, 100)}: ${e}`);
    }
  });
}

export async function fetchXML(url: string, timeoutMs = getDefaultTimeout(), options: FetchOptions = {}): Promise<Document> {
  return fetchParsed(url, timeoutMs, options, text => {
    const doc = new DOMParser().parseFromString(text, "text/xml");
    // A broken reply would otherwise read as a search with no results
    if (doc.getElementsByTagName("parsererror").length > 0) {
      throw new Error(`invalid XML in the reply from ${redactSecrets(url).slice(0, 100)}`);
    }
    return doc;
  });
}

/** Only a reply that could be read is kept */
async function fetchParsed<T>(url: string, timeoutMs: number, options: FetchOptions, parse: (text: string) => T): Promise<T> {
  const signal = options.signal ?? scope?.signal;
  // What is posted is a part of the question
  const key = options.body === undefined ? url : url + "?" + options.body;
  scope?.urls.push(key);
  if (signal?.aborted) throw new RequestCancelled();
  const cached = getCached(key);
  if (cached !== undefined) return parse(cached);
  const text = await fetchText(url, timeoutMs, { ...options, signal });
  const parsed = parse(text);
  putCached(key, text);
  return parsed;
}

/** One request, its turn at the service awaited; the reply is not kept */
export async function fetchText(url: string, timeoutMs = getDefaultTimeout(), options: FetchOptions = {}): Promise<string> {
  const { signal } = options;
  const slot = await turn(url, signal);
  try {
    const text = await send(url, timeoutMs, options);
    if (slot) note(slot.host);
    return text;
  } catch (e: any) {
    if (slot && !(e instanceof RequestCancelled)) note(slot.host, e);
    throw e;
  } finally {
    slot?.release();
  }
}

/** One request, given up when the signal says so or when the time is over */
function send(url: string, timeoutMs: number, options: FetchOptions): Promise<string> {
  const { signal } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new RequestCancelled());
    let canceller: (() => void) | undefined;
    let over = false;
    const stop = () => {
      try { canceller?.(); } catch { /* already finished */ }
    };
    const finish = (settle: () => void) => {
      if (over) return;
      over = true;
      clearTimeout(deadline);
      signal?.removeEventListener("abort", abort);
      inFlight.delete(abort);
      settle();
    };
    const abort = () => finish(() => { stop(); reject(new RequestCancelled()); });
    // Zotero 9 waits out a 503 with Retry-After on its own, past any timeout
    const deadline = setTimeout(() => finish(() => { stop(); reject(new Error("Request timeout")); }), timeoutMs + 1000);
    signal?.addEventListener("abort", abort);
    inFlight.add(abort);
    request(url, timeoutMs, options, cancel => {
      canceller = cancel;
      // Given up before the request got as far as this
      if (over) Promise.resolve().then(stop);
    }).then(text => finish(() => resolve(text)), e => finish(() => reject(e)));
  });
}

async function request(
  url: string,
  timeoutMs: number,
  { headers: extra, body, userContextId }: FetchOptions,
  cancellerReceiver: (cancel: () => void) => void,
): Promise<string> {
  const method = body === undefined ? "GET" : "POST";
  // Use Zotero.HTTP.request when available (handles proxies, certs, redirects natively)
  if (typeof Zotero !== "undefined" && Zotero.HTTP?.request) {
    try {
      const resp = await Zotero.HTTP.request(method, url, {
        ...(body === undefined ? {} : { body }),
        ...(userContextId ? { userContextId } : {}),
        timeout: timeoutMs,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "application/json, text/xml, */*",
          ...extra,
        },
        responseType: "text",
        // Zotero.HTTP.request otherwise retries 429/5xx answers (honoring
        // Retry-After, then backing off up to 5 min) for up to an hour, which
        // left the whole search waiting minutes on one throttled source.
        // The one retry of a 429 is safeSearch's, which says so.
        errorDelayMax: 0,
        noRetryOnThrottle: true,
        cancellerReceiver,
      } as any);
      if (resp.status >= 200 && resp.status < 300) {
        return resp.responseText;
      }
      throw new Error(formatHTTPError(resp.status, resp.statusText, resp.responseText));
    } catch (e: any) {
      const sanitized = sanitizeHTTPError(e) as Error & { retryAfter?: number };
      const retryAfter = Number(e?.xmlhttp?.getResponseHeader?.("Retry-After"));
      if (retryAfter > 0) sanitized.retryAfter = retryAfter;
      if (typeof Zotero !== "undefined") {
        Zotero.log("[InstantCite] Zotero.HTTP.request failed for " + redactSecrets(url).slice(0, 80) + ": " + sanitized.message);
      }
      throw sanitized;
    }
  }

  // Fallback to XMLHttpRequest (test environment or if Zotero.HTTP unavailable)
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url, true);
    xhr.timeout = timeoutMs;
    try { xhr.setRequestHeader("User-Agent", USER_AGENT); } catch (_) { /* forbidden in some contexts */ }
    xhr.setRequestHeader("Accept", "application/json, text/xml, */*");
    for (const [name, value] of Object.entries(extra ?? {})) xhr.setRequestHeader(name, value);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.responseText);
      } else {
        reject(new Error(formatHTTPError(xhr.status, xhr.statusText, xhr.responseText)));
      }
    };
    xhr.onerror = () => reject(new Error("Network error"));
    xhr.ontimeout = () => reject(new Error("Request timeout"));
    cancellerReceiver(() => xhr.abort());
    xhr.send(body);
  });
}

function formatHTTPError(status: number, statusText = "", body = ""): string {
  if (isCloudflareChallenge(body)) {
    return `HTTP ${status}: blocked by Cloudflare challenge`;
  }
  const detail = stripHTML(body).replace(/\s+/g, " ").trim();
  const suffix = detail ? `: ${detail.slice(0, 240)}` : "";
  return `HTTP ${status}: ${statusText || "request failed"}${suffix}`;
}

/** Mask API keys carried in a URL (Zotero.HTTP puts the URL in its error text). */
export function redactSecrets(text: string): string {
  return text.replace(/([?&](?:api_key|apikey|key|token|mailto|email)=)[^&\s"']*/gi, "$1***");
}

function sanitizeHTTPError(err: any): Error {
  const message = redactSecrets(String(err?.message ?? err));
  if (isCloudflareChallenge(message)) {
    const status = message.match(/status code\s+(\d+)|HTTP\s+(\d+)/i);
    const code = status?.[1] || status?.[2] || "403";
    return new Error(`HTTP ${code}: blocked by Cloudflare challenge`);
  }
  // A long address would push the status past the cut below
  const cleaned = stripHTML(message).replace(/\s+/g, " ").trim()
    .replace(/https?:\/\/[^\s"']{100,}/g, url => url.slice(0, 100) + "...");
  return new Error(cleaned.length > 300 ? cleaned.slice(0, 300) + "..." : cleaned);
}

function isCloudflareChallenge(text: string): boolean {
  return /Just a moment|Enable JavaScript and cookies|cf_chl|challenge-platform|Cloudflare/i.test(text);
}

function stripHTML(text: string): string {
  return text.replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ");
}

// Keep this export for test compatibility
export async function fetchWithTimeout(
  url: string,
  _options: RequestInit = {},
  timeoutMs = getDefaultTimeout(),
): Promise<Response> {
  const text = await fetchText(url, timeoutMs);
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    text: async () => text,
    json: async () => JSON.parse(text),
    headers: new Headers(),
  } as Response;
}
