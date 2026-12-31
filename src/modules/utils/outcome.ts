import { refusalMessage } from "../source-consent";

/** Words for how a lookup ended: not valid, not found, or the service did not answer. */

export interface IdentifierLookup {
  kind: "DOI" | "PMID" | "ISBN" | "OpenAlex ID";
  /** External sources that were asked */
  asked: string[];
  /** Sources that could have answered but are switched off */
  off?: string[];
  /** Those of them that gave no usable answer */
  failed: Array<{ source: string; error: string }>;
}

/** The status of the reply, when the error is one. */
export function statusOf(error: string): string | undefined {
  return error.match(/(?:HTTP|status code) (\d{3}|0)\b/)?.[1];
}

export function describeError(error: string): string {
  const status = statusOf(error);
  if (status === "429") return "rate limited";
  if (status?.startsWith("5")) return "server error " + status;
  if (status === "404") return "not found (HTTP 404)";
  if (/skipped after repeated failures/i.test(error)) return "not asked for a moment after repeated failures";
  if (/timed? ?out/i.test(error)) return "timed out";
  if (status === "0" || /network error/i.test(error)) return "no answer";
  if (/parse failed|invalid (?:XML|reply)/i.test(error)) return "broken reply";
  if (status && status !== "0") return `request failed (HTTP ${status})`;
  if (/HTTP (?:GET|POST) /.test(error)) return "request failed";
  // A request address carries the contact e-mail; it is not for the screen
  return error.replace(/https?:\/\/[^\s"']+/g, "the service");
}

const either = (names: string[]) => names.join(" or ");

/** Null when the ordinary result count says enough. */
export function describeOutcome(result: {
  invalid?: string;
  refused?: string;
  noSource?: boolean;
  onlineOff?: boolean;
  lookup?: IdentifierLookup;
  papers: unknown[];
  doiFallback?: boolean;
  unconfigured?: string[];
}): string | null {
  if (result.invalid) return `Not a valid ${result.invalid}, nothing was searched`;
  if (result.refused) {
    const said = refusalMessage(result.refused.split(", "));
    return result.papers.length > 0 || result.doiFallback ? said : `Nothing was looked up: ${said}`;
  }
  if (result.noSource) return "No source is selected, nothing was searched";
  if (result.onlineOff) return "Nothing found in My Library; every online source is switched off";
  if (result.unconfigured?.length && result.papers.length === 0) {
    return `${result.unconfigured.join(", ")} was not searched: it needs a free API token (Instant Cite settings)`;
  }
  const lookup = result.lookup;
  if (!lookup || (result.papers.length > 0 && !result.doiFallback)) return null;
  if (lookup.failed.length > 0) {
    const why = lookup.failed.map(f => f.source + ": " + describeError(f.error)).join("; ");
    return `${lookup.kind} could not be checked, service unavailable (${why})`;
  }
  if (lookup.asked.length === 0) return null;
  const off = lookup.off?.length ? ` (${lookup.off.join(", ")} ${lookup.off.length > 1 ? "are" : "is"} switched off)` : "";
  return `${lookup.kind} not found in ${either(lookup.asked)}${off}`;
}
