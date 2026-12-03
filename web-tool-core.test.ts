import { beforeEach, describe, expect, it, vi } from "vitest";

const MAX_INLINE_CONTENT_CHARS = 1_000;

await vi.hoisted(async () => {
	const { mkdtempSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = mkdtempSync(join(tmpdir(), "web-access-core-"));
	process.env.PI_CODING_AGENT_DIR = root;
	process.env.PI_WEB_ACCESS_CACHE_ROOT = root;
	// Hoisted code runs before MAX_INLINE_CONTENT_CHARS exists, so it repeats the value.
	writeFileSync(join(root, "web-search.json"), JSON.stringify({ maxInlineContentChars: 1_000 }));
});

vi.mock("./gemini-search.ts", async (original) => ({ ...await original<typeof import("./gemini-search.ts")>(), search: vi.fn() }));
vi.mock("./extract.ts", () => ({ fetchAllContent: vi.fn() }));
vi.mock("./auth-fetch.ts", async (original) => {
	const actual = await original<typeof import("./auth-fetch.ts")>();
	return { ...actual, resolveAuthFetchProfile: vi.fn(actual.resolveAuthFetchProfile) };
});

import type { Usage } from "@earendil-works/pi-ai";
import { resolveAuthFetchProfile } from "./auth-fetch.ts";
import type { ExtractedContent } from "./extract.ts";
import { fetchAllContent } from "./extract.ts";
import { search } from "./gemini-search.ts";
import { clearResults, getAllResults, storeResult, type StoredSearchData } from "./storage.ts";
import { createWebToolCore, DEFAULT_TOOL_NAMES, type WebToolCoreHost } from "./web-tool-core.ts";

const ANY_USAGE: Usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } };
const LONG_TITLE = "T".repeat(10_000);

function page(content: string, title = "Offline", url = "https://example.invalid"): ExtractedContent {
	return { url, title, content, error: null };
}

function host(overrides: Partial<WebToolCoreHost> = {}) {
	return {
		settings: {
			toolNames: DEFAULT_TOOL_NAMES,
			enabledTools: { webSearch: true, sourceCheck: true, fetchContent: true, getSearchContent: true },
			maxInlineContentChars: MAX_INLINE_CONTENT_CHARS,
			fetchModes: { defaultMode: "readable", allowedModes: ["readable", "raw", "answer"] },
		},
		storeFetchedContent: storeResult,
		publishResult: vi.fn<(data: StoredSearchData) => void>(),
		...overrides,
	} satisfies WebToolCoreHost;
}

function modelText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map(part => part.type === "text" ? part.text : "").join("");
}

beforeEach(() => {
	clearResults();
	vi.mocked(search).mockReset().mockResolvedValue({ provider: "exa", answer: "offline answer", results: [{ title: "Offline", url: "https://example.invalid", snippet: "snippet" }] } as never);
	vi.mocked(fetchAllContent).mockReset().mockResolvedValue([page("private source")]);
});

describe("source_check cancellation", () => {
	it("throws and stores nothing when the call is already cancelled", async () => {
		const testHost = host();
		const controller = new AbortController();
		controller.abort();

		await expect(createWebToolCore(testHost).sourceCheck({ claim: "offline claim" }, controller.signal)).rejects.toThrow();

		expect(testHost.publishResult).not.toHaveBeenCalled();
		expect(getAllResults()).toEqual([]);
	});

	it("throws and stores nothing when cancelled while a search runs", async () => {
		const testHost = host();
		const controller = new AbortController();
		vi.mocked(search).mockImplementation(async () => {
			controller.abort();
			return { provider: "exa", answer: "", results: [{ title: "Offline", url: "https://example.invalid", snippet: "" }] } as never;
		});

		await expect(createWebToolCore(testHost).sourceCheck({ claim: "offline claim", queries: ["a", "b"] }, controller.signal)).rejects.toThrow();

		expect(search).toHaveBeenCalledOnce();
		expect(testHost.publishResult).not.toHaveBeenCalled();
		expect(getAllResults()).toEqual([]);
	});

	it("throws and stores nothing when cancelled while result pages are fetched", async () => {
		const testHost = host();
		const controller = new AbortController();
		vi.mocked(fetchAllContent).mockImplementation(async () => {
			controller.abort();
			return [page("evidence")];
		});

		await expect(createWebToolCore(testHost).sourceCheck({ claim: "offline claim", fetchContent: true }, controller.signal)).rejects.toThrow();

		expect(testHost.publishResult).not.toHaveBeenCalled();
		expect(getAllResults()).toEqual([]);
	});
});

describe("provider timeout with a live caller signal", () => {
	const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

	it("keeps the other web_search results", async () => {
		vi.mocked(search).mockRejectedValueOnce(timeout());

		const result = await createWebToolCore(host()).webSearch({ queries: ["slow", "fast"] }, new AbortController().signal);

		expect(result.details.queryCount).toBe(2);
		expect(modelText(result)).toContain("offline answer");
		expect(modelText(result)).toContain("timeout");
	});

	it("stores the partial source_check artifact", async () => {
		const testHost = host();
		vi.mocked(search).mockRejectedValueOnce(timeout());
		vi.mocked(fetchAllContent).mockRejectedValueOnce(timeout());

		const result = await createWebToolCore(testHost).sourceCheck({ claim: "offline claim", queries: ["slow", "fast"], fetchContent: true }, new AbortController().signal);

		expect(testHost.publishResult).toHaveBeenCalledOnce();
		expect((result.details.artifact as { errors?: unknown }).errors).toEqual([{ query: "slow", error: "The operation was aborted due to timeout" }]);
		expect(result.details.sourceCount).toBe(1);
	});

	it("still throws web_search when the caller signal is aborted", async () => {
		const controller = new AbortController();
		vi.mocked(search).mockImplementation(async () => {
			controller.abort();
			throw timeout();
		});

		await expect(createWebToolCore(host()).webSearch({ query: "q" }, controller.signal)).rejects.toThrow();
	});
});

describe("session ownership of stored results", () => {
	it("returns not found for a stored result the host does not own", async () => {
		storeResult("foreign", { id: "foreign", type: "fetch", timestamp: Date.now(), urls: [page("private source")] });

		const read = await createWebToolCore(host({ ownsResult: () => false })).getSearchContent({ responseId: "foreign" });

		expect(read.details.error).toBe("Not found");
		expect(modelText(read)).not.toContain("private source");
	});
});

describe(`model-facing text within maxInlineContentChars "${MAX_INLINE_CONTENT_CHARS}"`, () => {
	it("bounds an approved summary together with its retrieval guidance", () => {
		const result = createWebToolCore(host()).buildSearchReturn({ queryList: ["q"], results: [], urls: [], includeContent: false, approvedSummary: "S".repeat(100_000) });

		expect(modelText(result).length).toBeLessThanOrEqual(MAX_INLINE_CONTENT_CHARS);
		expect(modelText(result)).toContain(`responseId "${result.details.searchId}"`);
		expect(result.details.truncated).toBe(true);
	});

	it("bounds a fetched-content page with a long title heading and continuation", async () => {
		storeResult("large", { id: "large", type: "fetch", timestamp: Date.now(), urls: [page("x".repeat(5_000), LONG_TITLE)] });

		const read = await createWebToolCore(host()).getSearchContent({ responseId: "large", offset: 10, limit: MAX_INLINE_CONTENT_CHARS });

		expect(modelText(read).length).toBeLessThanOrEqual(MAX_INLINE_CONTENT_CHARS);
		expect(modelText(read)).toContain(`offset: ${read.details.nextOffset}`);
	});

	it("bounds a findText match with a long title heading", async () => {
		storeResult("found", { id: "found", type: "fetch", timestamp: Date.now(), urls: [page(`${"needle ".repeat(3_000)}`, LONG_TITLE)] });

		const read = await createWebToolCore(host()).getSearchContent({ responseId: "found", findText: "needle" });

		expect(modelText(read).length).toBeLessThanOrEqual(MAX_INLINE_CONTENT_CHARS);
	});

	it("bounds a single fetch_content slice together with its continuation guidance", async () => {
		vi.mocked(fetchAllContent).mockResolvedValue([page("x".repeat(5_000))]);

		const result = await createWebToolCore(host()).fetchContent({ url: "https://example.invalid" });

		expect(modelText(result).length).toBeLessThanOrEqual(MAX_INLINE_CONTENT_CHARS);
		expect(result.details.truncated).toBe(true);
	});

	it("bounds content that fits alone but not with its stored-content notice", async () => {
		vi.mocked(fetchAllContent).mockResolvedValue([page("x".repeat(MAX_INLINE_CONTENT_CHARS - 10))]);

		const result = await createWebToolCore(host()).fetchContent({ url: "https://example.invalid" });

		expect(modelText(result).length).toBeLessThanOrEqual(MAX_INLINE_CONTENT_CHARS);
	});

	it("bounds page answers together with their headings and retrieval guidance", async () => {
		vi.mocked(fetchAllContent).mockResolvedValue([page("a", LONG_TITLE, "https://a.invalid"), page("b", LONG_TITLE, "https://b.invalid")]);
		const answerFromPage = vi.fn(async () => ({ text: "A".repeat(2_000) }));

		const result = await createWebToolCore(host({ answerFromPage })).fetchContent({ urls: ["https://a.invalid", "https://b.invalid"], mode: "answer", prompt: "q" } as never);

		expect(modelText(result).length).toBeLessThanOrEqual(MAX_INLINE_CONTENT_CHARS);
		expect(modelText(result)).toContain(`responseId: "${result.details.responseId}"`);
	});

	it("bounds an error for an unknown long responseId", async () => {
		const read = await createWebToolCore(host()).getSearchContent({ responseId: "r".repeat(2_000) });

		expect(read.details.error).toBe("Not found");
		expect(modelText(read).length).toBeLessThanOrEqual(MAX_INLINE_CONTENT_CHARS);
	});

	it("bounds a stored query error", async () => {
		storeResult("failed", { id: "failed", type: "search", timestamp: Date.now(), queries: [{ query: "q", answer: "", results: [], error: "E".repeat(5_000) }] });

		const read = await createWebToolCore(host()).getSearchContent({ responseId: "failed", queryIndex: 0 });

		expect(modelText(read).length).toBeLessThanOrEqual(MAX_INLINE_CONTENT_CHARS);
	});

	it("bounds a fetch_content parameter error", async () => {
		vi.mocked(resolveAuthFetchProfile).mockImplementationOnce(() => { throw new Error("E".repeat(5_000)); });

		const result = await createWebToolCore(host()).fetchContent({ url: "https://example.invalid", auth: "work" });

		expect(result.details.error).toHaveLength(5_000);
		expect(modelText(result).length).toBeLessThanOrEqual(MAX_INLINE_CONTENT_CHARS);
	});

	it("bounds a source_check report", async () => {
		vi.mocked(search).mockResolvedValue({ provider: "exa", answer: "", results: Array.from({ length: 20 }, (_, index) => ({ title: LONG_TITLE, url: `https://example.invalid/${index}`, snippet: "" })) } as never);

		const result = await createWebToolCore(host()).sourceCheck({ claim: "offline claim" });

		expect(modelText(result).length).toBeLessThanOrEqual(MAX_INLINE_CONTENT_CHARS);
		expect(modelText(result)).toContain(`Artifact responseId: ${result.details.responseId}`);
	});
});

describe("page answer usage", () => {
	it("sums usage of successful and failed page answers into the fetch_content result", async () => {
		vi.mocked(fetchAllContent).mockResolvedValue([page("a", "A", "https://a.invalid"), page("b", "B", "https://b.invalid")]);
		const answerFromPage = vi.fn()
			.mockResolvedValueOnce({ text: "answer", usage: ANY_USAGE })
			.mockRejectedValueOnce(Object.assign(new Error("Page answer model returned an empty response"), { usage: ANY_USAGE }));

		const result = await createWebToolCore(host({ answerFromPage })).fetchContent({ urls: ["https://a.invalid", "https://b.invalid"], mode: "answer", prompt: "q" } as never);

		expect(result.usage).toEqual({ ...ANY_USAGE, input: 20, output: 10, totalTokens: 30, cost: { ...ANY_USAGE.cost, input: 0.02, output: 0.04, total: 0.06 } });
	});
});
