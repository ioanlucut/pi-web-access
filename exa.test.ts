import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { searchWithExa } from "./exa.ts";

vi.mock("node:fs", () => ({ existsSync: () => false }));
// The keyed API path checks the API host's addresses; answer offline with a public address.
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.216.34", family: 4 }] }));

const BASIC_TOOL_TEXT = "Title: Basic result\nURL: https://basic.example/\nText: Basic content";
const mockFetch = vi.fn<typeof fetch>();

beforeEach(() => {
	vi.stubEnv("EXA_API_KEY", "");
	vi.stubGlobal("fetch", mockFetch);
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.resetAllMocks();
});

describe("Exa MCP filtered search", () => {
	it("falls back to the basic tool when the advanced tool hits its deadline", async () => {
		mockFetch
			.mockRejectedValueOnce(new DOMException("The operation was aborted due to timeout", "TimeoutError"))
			.mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: BASIC_TOOL_TEXT }] } }));

		const result = await searchWithExa("offline", { recencyFilter: "week", signal: new AbortController().signal });

		expect(result?.results.map(({ url }) => url)).toEqual(["https://basic.example/"]);
		expect(mockFetch.mock.calls.map(([url]) => String(url))).toEqual([
			"https://mcp.exa.ai/mcp?tools=web_search_advanced_exa",
			"https://mcp.exa.ai/mcp?tools=web_search_exa",
		]);
	});

	it("stops when the caller aborts the advanced tool", async () => {
		const controller = new AbortController();
		mockFetch.mockImplementationOnce(async () => {
			controller.abort();
			throw new Error("socket closed");
		});

		await expect(searchWithExa("offline", { recencyFilter: "week", signal: controller.signal })).rejects.toThrow("socket closed");
		expect(mockFetch).toHaveBeenCalledOnce();
	});
});

describe("Exa result count", () => {
	const requestedCount = (call: number) => {
		const body = JSON.parse(String(mockFetch.mock.calls[call][1]?.body));
		return body.params?.arguments?.numResults ?? body.numResults;
	};

	it.each([
		["basic MCP tool", {}],
		["advanced MCP tool", { recencyFilter: "week" as const }],
	])("clamps numResults for the %s", async (_tool, filters) => {
		mockFetch.mockResolvedValue(Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: BASIC_TOOL_TEXT }] } }));

		await searchWithExa("offline", { ...filters, numResults: 1000 });

		expect(requestedCount(0)).toBe(20);
	});

	it("floors and clamps numResults for the API", async () => {
		vi.stubEnv("EXA_API_KEY", "offline-key");
		mockFetch.mockResolvedValue(Response.json({ results: [] }));

		await searchWithExa("offline", { numResults: 2.5 });

		expect(requestedCount(0)).toBe(2);
	});
});
