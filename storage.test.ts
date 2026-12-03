import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractedContent } from "./extract.ts";
import { clearResults, getAllResults, getFetchCacheDir, getResult, LIVE_RESULT_LIMITS, storeFetchedContentResult, storeResult, type StoredSearchData } from "./storage.ts";

const CACHE_ENTRY_LIMIT = 128;
const ONE_HOUR_MS = 60 * 60 * 1000;

function page(content: string): ExtractedContent {
	return { url: "https://example.invalid", title: "Offline", content, error: null };
}

function searchData(id: string, answer = "answer", timestamp = Date.now()) {
	return { id, type: "search" as const, timestamp, queries: [{ query: "q", answer, results: [], error: null }] };
}

beforeEach(() => {
	process.env.PI_WEB_ACCESS_CACHE_ROOT = mkdtempSync(join(tmpdir(), "web-access-storage-"));
	clearResults();
});

afterEach(() => {
	clearResults();
});

describe("fetched bodies", () => {
	it("reports a body unavailable once its cache file is evicted", () => {
		for (let index = 0; index < CACHE_ENTRY_LIMIT + 2; index++) {
			storeFetchedContentResult(`limit_${index}`, { id: `limit_${index}`, type: "fetch", timestamp: Date.now(), urls: [page("x".repeat(1_000))] });
		}
		const files = readdirSync(getFetchCacheDir());
		const evicted = getAllResults().find(result => !files.includes(`${result.id}.json`))!;

		const read = getResult(evicted.id)!;

		expect(read.urls![0].content).toBe("");
		expect(read.urls![0].error).toContain("missing or expired");
	});

	it("keeps the metadata of an expired body when another body is stored", () => {
		storeResult("expired", { id: "expired", type: "fetch", timestamp: Date.now() - ONE_HOUR_MS, urls: [page("old private text")] });

		storeFetchedContentResult("fresh", { id: "fresh", type: "fetch", timestamp: Date.now(), urls: [page("x")] });

		expect(JSON.stringify(getAllResults())).not.toContain("old private text");
		expect(getResult("expired")!.urls![0].url).toBe("https://example.invalid");
	});

	it("keeps only metadata in memory for a body stored in the cache", () => {
		storeFetchedContentResult("cached", { id: "cached", type: "fetch", timestamp: Date.now(), urls: [page("private source")] });
		getResult("cached");

		expect(JSON.stringify(getAllResults())).not.toContain("private source");
		expect(getResult("cached")!.urls![0].content).toBe("private source");
	});
});

describe("live search and research results", () => {
	it.each([
		["search", searchData("expired_search", "old private text", Date.now() - ONE_HOUR_MS)],
		["research", { id: "expired_research", type: "research" as const, timestamp: Date.now() - ONE_HOUR_MS, artifact: { summary: "old private text" } }],
	])("returns no %s result past its TTL", (_type, data) => {
		storeResult(data.id, data);

		expect(getResult(data.id)).toBeNull();
		expect(JSON.stringify(getAllResults())).not.toContain("old private text");
	});

	it("drops the oldest result past the entry limit", () => {
		for (let index = 0; index <= LIVE_RESULT_LIMITS.maxEntries; index++) storeResult(`entry_${index}`, searchData(`entry_${index}`));

		expect(getAllResults()).toHaveLength(LIVE_RESULT_LIMITS.maxEntries);
		expect(getResult("entry_0")).toBeNull();
		expect(getResult(`entry_${LIVE_RESULT_LIMITS.maxEntries}`)).not.toBeNull();
	});

	it("lists no result past its TTL before any read", () => {
		storeResult("expired_list", searchData("expired_list", "old private text", Date.now() - ONE_HOUR_MS));
		storeResult("fresh_list", searchData("fresh_list"));

		expect(getAllResults().map(result => result.id)).toEqual(["fresh_list"]);
	});

	it.each([
		["fetch body", { id: "huge", type: "fetch" as const, timestamp: Date.now(), urls: [page("x".repeat(LIVE_RESULT_LIMITS.maxBytes + 1))] }, (read: StoredSearchData) => read.urls![0]],
		["search answer", searchData("huge", "x".repeat(LIVE_RESULT_LIMITS.maxBytes + 1)), (read: StoredSearchData) => read.queries![0]],
	])("keeps only metadata of a %s above the byte limit and evicts nothing else", (_type, data, part) => {
		storeResult("small", searchData("small"));

		storeResult(data.id, data);

		expect(Buffer.byteLength(JSON.stringify(getAllResults()))).toBeLessThanOrEqual(LIVE_RESULT_LIMITS.maxBytes);
		expect(getResult("small")).not.toBeNull();
		expect(part(getResult("huge")!).error).toContain("too large");
	});

	it("drops the oldest result past the byte limit", () => {
		const answer = "x".repeat(LIVE_RESULT_LIMITS.maxBytes / 4);
		for (let index = 0; index < 4; index++) storeResult(`bytes_${index}`, searchData(`bytes_${index}`, answer));

		expect(getResult("bytes_0")).toBeNull();
		expect(getResult("bytes_3")).not.toBeNull();
	});
});
