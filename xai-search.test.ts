import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { searchWithXai } from "./xai-search.ts";

vi.mock("node:fs", () => ({ existsSync: () => false }));

const SOURCE_URLS = Array.from({ length: 8 }, (_, index) => `https://source.example/${index}`);
const XAI_CONTEXT = {
	modelRegistry: {
		find: (_provider: string, id: string) => ({ id, provider: "xai" }),
		getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "offline-key", headers: {} }),
	},
} as unknown as ExtensionContext;

beforeEach(() => {
	vi.stubGlobal("fetch", vi.fn(async () => Response.json({
		output: [{ type: "message", content: [{ type: "output_text", text: "Answer" }] }],
		citations: SOURCE_URLS,
	})));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("xAI search result count", () => {
	it(`returns "5" sources when numResults is omitted`, async () => {
		const result = await searchWithXai("offline", {}, XAI_CONTEXT);

		expect(result.results.map(({ url }) => url)).toEqual(SOURCE_URLS.slice(0, 5));
	});

	it("returns the requested number of sources", async () => {
		const result = await searchWithXai("offline", { numResults: 2 }, XAI_CONTEXT);

		expect(result.results.map(({ url }) => url)).toEqual(SOURCE_URLS.slice(0, 2));
	});
});
