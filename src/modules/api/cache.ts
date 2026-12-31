/**
 * Answers of the outside services, in memory only: they expire, their number
 * and size are limited, and they go away with the add-on. Only the caller that
 * read a reply in full puts it here.
 */
import { isShutDown } from "../lifecycle";

const TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 100;
const MAX_CHARS = 8 * 1024 * 1024;

const entries = new Map<string, { text: string; expires: number }>();
let size = 0;

/** The address without what says who is asking */
export function cacheKey(url: string): string {
  return url.replace(/([?&])(?:api_key|apikey|key|token|mailto|email)=[^&]*&?/gi, "$1").replace(/[?&]$/, "");
}

function drop(key: string) {
  size -= entries.get(key)?.text.length ?? 0;
  entries.delete(key);
}

export function getCached(url: string): string | undefined {
  if (isShutDown()) clearCache();
  const key = cacheKey(url);
  const entry = entries.get(key);
  if (!entry) return undefined;
  if (entry.expires <= Date.now()) {
    drop(key);
    return undefined;
  }
  // The one used last is the last to be dropped
  entries.delete(key);
  entries.set(key, entry);
  return entry.text;
}

export function putCached(url: string, text: string): void {
  if (isShutDown() || text.length > MAX_CHARS / 4) return;
  const key = cacheKey(url);
  drop(key);
  entries.set(key, { text, expires: Date.now() + TTL_MS });
  size += text.length;
  for (const oldest of entries.keys()) {
    if (entries.size <= MAX_ENTRIES && size <= MAX_CHARS) break;
    drop(oldest);
  }
}

export function dropCached(url: string): void {
  drop(cacheKey(url));
}

export function clearCache(): void {
  entries.clear();
  size = 0;
}
