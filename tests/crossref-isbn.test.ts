import { expect, it, vi } from "vitest";

const fetch = vi.hoisted(() => vi.fn());
vi.mock("../src/modules/api/base-client", async (original) => ({ ...(await original() as any), fetchJSON: fetch }));
import { searchCrossRef } from "../src/modules/api/crossref";

it("states the ISBN of a book found by its ISBN, and only then", async () => {
  fetch.mockResolvedValue({ message: { "total-results": 1, items: [
    { DOI: "10.5555/b", type: "book", title: ["Handbook: Pathology"], ISBN: ["http://id.crossref.org/isbn/9780306406157", "9783161484100"] },
    { DOI: "10.5555/b.ch1", type: "other", title: ["Gunshot wounds"], ISBN: ["9780306406157"] },
  ] } });
  const { results } = await searchCrossRef({ query: "9780306406157" });
  expect(results.map(p => p.isbn)).toEqual(["9780306406157 9783161484100", undefined]);
  expect((await searchCrossRef({ query: "978-0-306-40615-7" })).results[0].isbn).toBe("9780306406157 9783161484100");
  expect((await searchCrossRef({ query: "handbook pathology" })).results[0].isbn).toBeUndefined();
});
