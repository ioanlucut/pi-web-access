import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { search } from "./gemini-search.ts";

const { grounding, mockLookup } = vi.hoisted(() => ({
	grounding: { uri: "" },
	mockLookup: vi.fn<() => Promise<Array<{ address: string; family: number }>>>(),
}));
vi.mock("node:fs", () => ({ existsSync: () => false }));
vi.mock("node:dns/promises", () => ({ lookup: mockLookup }));
vi.mock("./gemini-api.ts", () => ({
	getApiKey: async () => "offline-key",
	getVersionedApiBase: () => "https://offline.invalid/v1beta",
	isGatewayConfigured: () => false,
	isGeminiApiAvailable: () => true,
	redactGeminiApiResponse: () => "",
	fetchGeminiApi: async () => Response.json({ candidates: [{
		content: { parts: [{ text: "Offline answer" }] },
		groundingMetadata: { groundingChunks: [{ web: { title: "Source", uri: grounding.uri } }] },
	}] }),
}));
vi.mock("./gemini-adc.ts", () => ({ isGeminiAdcAvailable: () => false }));
vi.mock("./gemini-web.ts", () => ({ isGeminiWebAvailable: async () => null }));

beforeEach(() => {
	mockLookup.mockResolvedValue([{ address: "142.250.1.1", family: 4 }]);
	vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://example.com/article" } })));
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("Gemini grounding redirects", () => {
	it.each([
		"http://vertexaisearch.cloud.google.com/grounding-api-redirect/token",
		"https://vertexaisearch.cloud.google.com.evil.invalid/grounding-api-redirect/token",
		"https://evil.invalid/vertexaisearch.cloud.google.com/grounding-api-redirect/token",
		"http://127.0.0.1/?next=vertexaisearch.cloud.google.com/grounding-api-redirect/token",
		"https://vertexaisearch.cloud.google.com:444/grounding-api-redirect/token",
		"https://user:password@vertexaisearch.cloud.google.com/grounding-api-redirect/token",
		"https://vertexaisearch.cloud.google.com/grounding-api-redirect-evil/token",
	])("does not request a lookalike redirect URL: %s", async uri => {
		grounding.uri = uri;
		const result = await search("offline", { provider: "gemini" });
		expect(result.results[0].url).toBe(uri);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("checks DNS with the shared SSRF guard before the manual HEAD request", async () => {
		grounding.uri = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/token";
		const result = await search("offline", { provider: "gemini" });
		expect(mockLookup).toHaveBeenCalledWith("vertexaisearch.cloud.google.com", { all: true, verbatim: true });
		expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.any(URL), expect.objectContaining({ method: "HEAD", redirect: "manual", signal: expect.any(AbortSignal) }));
		expect(result.results[0].url).toBe("https://example.com/article");
	});

	it("does not request an allowed hostname that resolves to a private address", async () => {
		grounding.uri = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/token";
		mockLookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
		const result = await search("offline", { provider: "gemini" });
		expect(fetch).not.toHaveBeenCalled();
		expect(result.results[0].url).toBe(grounding.uri);
	});
});
