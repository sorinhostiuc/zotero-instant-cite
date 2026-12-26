import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchJSON, redactSecrets } from "../src/modules/api/base-client";
import { lookupCrossRefDOI, lookupCrossRefPII, searchCrossRef } from "../src/modules/api/crossref";
import { searchPubMed } from "../src/modules/api/pubmed";
import { lookupOpenAlexWork } from "../src/modules/api/openalex";
import { searchOpenLibrary } from "../src/modules/api/open-library";
import { describeError } from "../src/modules/utils/outcome";

vi.mock("../src/modules/api/base-client", async load => ({ ...(await load<object>()), fetchJSON: vi.fn() }));

beforeEach(() => {
  (globalThis as any).Zotero = { log: () => {}, Prefs: { get: () => undefined } };
  vi.mocked(fetchJSON).mockResolvedValue({ error: "maintenance" });
});

describe("a 200 reply of another shape", () => {
  it.each([
    ["CrossRef DOI", () => lookupCrossRefDOI("10.1234/abc")],
    ["CrossRef PII", () => lookupCrossRefPII("S0379073820301234")],
    ["CrossRef search", () => searchCrossRef({ query: "forensic" })],
    ["PubMed", () => searchPubMed({ query: "12345678" })],
    ["OpenAlex", () => lookupOpenAlexWork("W2741809807")],
    ["OpenLibrary", () => searchOpenLibrary({ query: "9780306406157" })],
  ])("from %s is a broken reply, not an empty result", async (_name, run) => {
    const error = await run().then(() => "no error", String);
    expect(describeError(error)).toBe("broken reply");
  });
});

describe("an error that carries the request address", () => {
  const url = "https://api.crossref.org/works?mailto=someone%40example.org";

  it.each([`HTTP GET ${url} failed with status code 0:`, "Error: HTTP 0"])("says no answer for %s", error => {
    expect(describeError(error)).toBe("no answer");
  });

  it("never repeats the address or the contact e-mail", () => {
    expect(describeError(`NS_ERROR_UNKNOWN_HOST for ${url}`)).not.toMatch(/https?:|example\.org/);
    expect(redactSecrets(url)).not.toContain("example.org");
  });
});
