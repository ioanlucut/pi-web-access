import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfigJson } from "./config-json.ts";

const { config } = vi.hoisted(() => ({ config: { text: '{"apiKey": secret-credential-fragment}' } }));
vi.mock("node:fs", async (importOriginal) => ({
	...await importOriginal<typeof import("node:fs")>(),
	existsSync: () => true,
	readFileSync: () => config.text,
	statSync: () => ({ mtimeMs: 1, size: config.text.length }),
}));
vi.mock("./utils.ts", async (importOriginal) => ({
	...await importOriginal<typeof import("./utils.ts")>(),
	getWebSearchConfigPath: () => "/offline/web-search.json",
}));

beforeEach(() => {
	vi.resetModules();
	vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Offline test forbids network requests"); }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("config JSON diagnostics", () => {
	it.each([null, false, [], { apiKey: "offline-value" }])("preserves valid JSON values: %j", value => {
		expect(parseConfigJson(JSON.stringify(value), "web-search.json")).toEqual(value);
	});

	it("reports only the filename and numeric parser location", () => {
		vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
			throw new SyntaxError("secret-credential at position 14 (line 2 column 7)");
		});
		expect(() => parseConfigJson("invalid", "web-search.json")).toThrow("Failed to parse web-search.json: invalid JSON at position 14 (line 2 column 7)");
	});

	it("keeps the safe local-only curator default for malformed JSON", async () => {
		const { resolveCuratorNetworkConfig } = await import("./utils.ts");
		expect(resolveCuratorNetworkConfig()).toEqual({ enabled: false, host: "localhost", bind: "127.0.0.1" });
	});

	it.each([
		["provider", async () => (await import("./brave.ts")).isBraveAvailable()],
		["OpenAI", async () => (await import("./openai-search.ts")).isOpenAISearchAvailable()],
		["Gemini API", async () => (await import("./gemini-api.ts")).isGeminiApiAvailableWithVideo()],
		["Exa", async () => (await import("./exa.ts")).hasExaApiKey()],
		["AnySearch", async () => (await import("./anysearch.ts")).searchWithAnySearch("offline")],
		["Bright Data Unlocker", async () => (await import("./brightdata-unlocker.ts")).isBrightDataUnlockerAvailable()],
		["Linkup", async () => (await import("./linkup.ts")).isLinkupAvailable()],
		["Baizhi", async () => (await import("./baizhi.ts")).isBaizhiAvailable()],
		["Z.ai", async () => (await import("./zai.ts")).isZaiAvailable()],
		["SSRF policy", async () => (await import("./ssrf-protection.ts")).loadSsrfConfig()],
		["feature gate", async () => (await import("./feature-config.ts")).isImageEnabled()],
		["video", async () => (await import("./video-extract.ts")).isVideoFile("/video.mp4")],
		["browser cookies", async () => (await import("./gemini-web-config.ts")).getBrowserCookieSelectionFromConfig()],
		["proxy", async () => (await import("./utils.ts")).loadConfiguredProxy()],
		["ADC selection", async () => (await import("./gemini-adc.ts")).isAdcAuthSelected()],
		["search routing", async () => (await import("./gemini-search.ts")).getConfiguredSearchRouting()],
		["tool config", async () => (await import("./web-tool-core.ts")).parseConfigRoot(config.text)],
	])("does not expose credentials from malformed %s config", async (_label, load) => {
		let error: unknown;
		try { await load(); } catch (caught) { error = caught; }
		expect(error).toBeInstanceOf(Error);
		expect(String(error)).toContain("web-search.json");
		expect(String(error)).not.toContain("secret");
		expect(String(error)).not.toContain("apiKey");
		expect((error as Error).cause).toBeUndefined();
	});
});
