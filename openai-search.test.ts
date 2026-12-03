import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { searchWithCurrentModelOpenAI, searchWithOpenAI } from "./openai-search.ts";

vi.mock("node:fs", () => ({ existsSync: () => false }));
// The API path checks addresses before connecting; keep the tests offline with one public answer.
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.216.34", family: 4 }] }));

const OFFICIAL_MODEL = { id: "gpt-5", provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" };
const CODEX_MODEL = { id: "gpt-5", provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" };
const SOURCE_URLS = Array.from({ length: 8 }, (_, index) => `https://source.example/${index}`);
const SEARCH_OUTPUT = [
	{ type: "web_search_call", action: { sources: SOURCE_URLS.map(url => ({ url, title: url })) } },
	{ type: "message", content: [{ type: "output_text", text: "Answer" }] },
];

const mockFetch = vi.fn<typeof fetch>();

function contextFor(model: object, resolved: object): ExtensionContext {
	return {
		model,
		modelRegistry: {
			getAll: () => [model],
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "offline-key", headers: {}, ...resolved }),
		},
	} as unknown as ExtensionContext;
}

beforeEach(() => {
	mockFetch.mockImplementation(async () => Response.json({ output: SEARCH_OUTPUT }));
	vi.stubGlobal("fetch", mockFetch);
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("current-model OpenAI search endpoint", () => {
	it.each([
		["official", OFFICIAL_MODEL],
		["Codex", CODEX_MODEL],
	])("refuses to send the %s credential when auth resolves another endpoint", async (_label, model) => {
		const ctx = contextFor(model, { baseUrl: "https://other.invalid/v1" });

		await expect(searchWithCurrentModelOpenAI("offline", {}, ctx)).rejects.toThrow("Current model is not backed by an official OpenAI or Azure Responses endpoint");
		expect(mockFetch).not.toHaveBeenCalled();
	});

	it("sends the credential to the auth-resolved official endpoint", async () => {
		const ctx = contextFor(OFFICIAL_MODEL, { baseUrl: "https://api.openai.com/v1/" });

		await searchWithCurrentModelOpenAI("offline", {}, ctx);

		expect(mockFetch.mock.calls.map(([url]) => String(url))).toEqual(["https://api.openai.com/v1/responses"]);
	});
});

describe("OpenAI search result count", () => {
	it(`returns "5" sources when numResults is omitted`, async () => {
		const result = await searchWithCurrentModelOpenAI("offline", {}, contextFor(OFFICIAL_MODEL, {}));

		expect(result.results.map(({ url }) => url)).toEqual(SOURCE_URLS.slice(0, 5));
	});
});

describe("OpenAI search cancellation", () => {
	it("rejects when the caller aborts while Pi resolves credentials", async () => {
		const controller = new AbortController();
		const ctx = {
			modelRegistry: { getAll: () => [OFFICIAL_MODEL], getApiKeyAndHeaders: () => new Promise(() => {}) },
		} as unknown as ExtensionContext;

		const search = searchWithOpenAI("offline", { signal: controller.signal }, ctx);
		controller.abort();

		await expect(search).rejects.toThrow("Aborted");
		expect(mockFetch).not.toHaveBeenCalled();
	});
});
