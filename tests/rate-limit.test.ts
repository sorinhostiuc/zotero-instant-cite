import { expect, it, vi } from "vitest";
import { orchestrateSearch } from "../src/modules/search-orchestrator";
import { searchPubMed } from "../src/modules/api/pubmed";
import { searchCrossRef } from "../src/modules/api/crossref";

vi.mock("../src/modules/api/pubmed", () => ({ searchPubMed: vi.fn() }));
vi.mock("../src/modules/api/crossref", () => ({ searchCrossRef: vi.fn(), lookupCrossRefDOI: vi.fn(), lookupCrossRefPII: vi.fn() }));

// base-client.ts never retries. The one retry of a 429 is in safeSearch
// (search-orchestrator.ts, commit 9bee1f5); this pins its cost and that it is said.
it("asks a rate limited source twice and keeps what the others returned", async () => {
  vi.useFakeTimers();
  vi.mocked(searchPubMed).mockRejectedValue(new Error("HTTP 429: Too Many Requests"));
  vi.mocked(searchCrossRef).mockResolvedValue({
    results: [{ id: "c", title: "Forensic medicine", authors: [], isOpenAccess: false, sources: ["CrossRef"] }],
    totalCount: 1, source: "CrossRef",
  } as any);

  const running = orchestrateSearch({ query: "forensic medicine", sources: ["PubMed", "CrossRef"] });
  await vi.advanceTimersByTimeAsync(10_000);
  const result = await running;
  vi.useRealTimers();

  expect(searchPubMed).toHaveBeenCalledTimes(2);
  expect(searchCrossRef).toHaveBeenCalledTimes(1);
  expect(result.papers).toHaveLength(1);
  expect(result.errors.map(e => e.source)).toEqual(["PubMed"]);
});

it("says it is waiting before it tries a rate limited source again", async () => {
  vi.useFakeTimers();
  vi.mocked(searchPubMed).mockReset().mockRejectedValue(new Error("HTTP 429: Too Many Requests"));
  vi.mocked(searchCrossRef).mockReset().mockResolvedValue({ results: [], totalCount: 0, source: "CrossRef" } as any);
  const notices: Array<string | undefined> = [];

  const running = orchestrateSearch({ query: "forensic medicine", sources: ["PubMed", "CrossRef"] },
    p => notices.push(p.notice));
  await vi.advanceTimersByTimeAsync(100);
  expect(notices.at(-1)).toBe("PubMed is rate limited, trying once more in 3 s");
  expect(searchPubMed).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10_000);
  await running;
  vi.useRealTimers();
  expect(notices.at(-1)).toBeUndefined();
});

it("does not retry because 429 appears in a message that is not the status", async () => {
  vi.mocked(searchPubMed).mockReset()
    .mockRejectedValue(new Error("HTTP 400: Bad Request: no record 429"));
  await orchestrateSearch({ query: "case 429", sources: ["PubMed"] });
  expect(searchPubMed).toHaveBeenCalledTimes(1);
});
