import { afterEach, describe, expect, it, vi } from "vitest";
import { searchWithBrave } from "./brave.ts";
import { search, type SearchProviderError } from "./gemini-search.ts";
import { searchWithKeenable } from "./keenable.ts";
import type { SearchResponse } from "./perplexity.ts";

const { ROUTING_CONFIG } = vi.hoisted(() => ({
	ROUTING_CONFIG: JSON.stringify({ searchRouting: { providers: ["brave", "keenable"], fallbackOn: ["transient", "network"] } }),
}));

vi.mock("node:fs", async importOriginal => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const isConfig = (path: unknown) => String(path).endsWith("web-search.json");
	return {
		...actual,
		existsSync: (path: string) => isConfig(path) || actual.existsSync(path),
		readFileSync: ((path: string, ...rest: unknown[]) => isConfig(path) ? ROUTING_CONFIG : (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest)) as typeof actual.readFileSync,
	};
});
vi.mock("./brave.ts", () => ({ isBraveAvailable: () => true, searchWithBrave: vi.fn() }));
vi.mock("./keenable.ts", () => ({ isKeenableAvailable: () => true, searchWithKeenable: vi.fn() }));
vi.mock("./gemini-web.ts", () => ({ isGeminiWebAvailable: async () => null }));

const FALLBACK_RESPONSE: SearchResponse = { answer: "Fallback answer", results: [{ title: "Fallback", url: "https://fallback.example/", snippet: "" }] };
const SOURCE_URLS = Array.from({ length: 8 }, (_, index) => `https://source.example/${index}`);
const EIGHT_RESULTS: SearchResponse = {
	answer: "Answer",
	results: SOURCE_URLS.map(url => ({ title: url, url, snippet: "" })),
	inlineContent: [SOURCE_URLS[0], SOURCE_URLS[6]].map(url => ({ url, title: url, content: "Content", error: null })),
};

afterEach(() => { vi.resetAllMocks(); });

describe("configured search routing cancellation", () => {
	it.each([
		["the request deadline", new DOMException("The operation was aborted due to timeout", "TimeoutError")],
		["response-body decoding at the deadline", new DOMException("The operation was aborted.", "AbortError")],
	])("falls back when %s aborts the provider", async (_label, error) => {
		vi.mocked(searchWithBrave).mockRejectedValue(error);
		vi.mocked(searchWithKeenable).mockResolvedValue(FALLBACK_RESPONSE);

		const result = await search("offline", { signal: new AbortController().signal });

		expect(result).toMatchObject({ provider: "keenable", answer: "Fallback answer" });
	});

	it.each([
		["while decoding the response body", new DOMException("The operation was aborted.", "AbortError")],
		["with an error that does not name the abort", new Error("socket closed")],
	])("stops when the caller aborts %s", async (_label, error) => {
		const controller = new AbortController();
		vi.mocked(searchWithBrave).mockImplementation(async () => {
			controller.abort();
			throw error;
		});

		await expect(search("offline", { signal: controller.signal })).rejects.toMatchObject({ kind: "aborted" } satisfies Partial<SearchProviderError>);
		expect(searchWithKeenable).not.toHaveBeenCalled();
	});
});

describe("search result cap", () => {
	it(`keeps "5" results when numResults is omitted`, async () => {
		vi.mocked(searchWithBrave).mockResolvedValue(EIGHT_RESULTS);

		const result = await search("offline", { provider: "brave" });

		expect(result.results.map(({ url }) => url)).toEqual(SOURCE_URLS.slice(0, 5));
		expect(result.inlineContent?.map(({ url }) => url)).toEqual([SOURCE_URLS[0]]);
	});

	it("keeps the requested number of results and only their inline content", async () => {
		vi.mocked(searchWithBrave).mockResolvedValue(EIGHT_RESULTS);

		const result = await search("offline", { provider: "brave", numResults: 2 });

		expect(result.results.map(({ url }) => url)).toEqual(SOURCE_URLS.slice(0, 2));
		expect(result.inlineContent?.map(({ url }) => url)).toEqual([SOURCE_URLS[0]]);
	});

	it("drops inline content when no retained result has any", async () => {
		vi.mocked(searchWithBrave).mockResolvedValue({ ...EIGHT_RESULTS, inlineContent: [EIGHT_RESULTS.inlineContent![1]] });

		const result = await search("offline", { provider: "brave", numResults: 2 });

		expect(result).not.toHaveProperty("inlineContent");
	});

	it("caps each provider response in a multi-provider search", async () => {
		vi.mocked(searchWithBrave).mockResolvedValue(EIGHT_RESULTS);
		vi.mocked(searchWithKeenable).mockResolvedValue(FALLBACK_RESPONSE);

		const result = await search("offline", { provider: ["brave", "keenable"], numResults: 1 });

		expect(result.providerResponses?.map(({ results }) => results.length)).toEqual([1, 1]);
		expect(result.results.map(({ url }) => url)).toEqual([SOURCE_URLS[0], FALLBACK_RESPONSE.results[0].url]);
		expect(result.inlineContent?.map(({ url }) => url)).toEqual([SOURCE_URLS[0]]);
	});
});
