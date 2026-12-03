import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// One in-memory web-search.json; statSync's size changes with the text, so the module's config cache sees each edit.
const { config } = vi.hoisted(() => ({ config: { text: "{}" } }));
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

const PUBLIC = [{ address: "93.184.216.34", family: 4 }];
const lookup = vi.fn(async () => PUBLIC);
const setDomainPolicy = (domainPolicy: unknown) => { config.text = JSON.stringify({ fetchContent: { domainPolicy } }); };
const load = async () => (await import("./ssrf-protection.ts")).loadFetchContentDomainPolicy();

beforeEach(() => {
	vi.resetModules();
	vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Offline test forbids network requests"); }));
});
afterEach(() => { vi.unstubAllGlobals(); lookup.mockClear(); });

describe("fetch_content domain policy config", () => {
	it("is empty when web-search.json sets none", async () => {
		config.text = "{}";
		expect(await load()).toEqual({ allow: [], deny: [] });
	});

	it("normalizes hostnames and keeps IPv4 literals", async () => {
		setDomainPolicy({ allow: [" Example.COM. ", "10.0.0.1"], deny: null });
		expect(await load()).toEqual({ allow: ["example.com", "10.0.0.1"], deny: [] });
	});

	it.each([
		["a list that is not an array", { allow: "example.com" }, "must be an array of hostnames"],
		["an entry that is not a string", { deny: ["ok.com", 42] }, "entry 2 is number"],
		["a URL instead of a hostname", { allow: ["https://example.com/path"] }, "contains an invalid hostname"],
		["a label longer than 63 characters", { deny: [`${"a".repeat(64)}.com`] }, "contains an invalid hostname"],
		["a policy that is not an object", ["example.com"], "domainPolicy in /offline/web-search.json must be an object"],
	])("rejects %s, so a typo cannot silently disable the policy", async (_case, policy, message) => {
		setDomainPolicy(policy);
		await expect(load()).rejects.toThrow(message);
	});
});

describe("fetch_content domain policy enforcement", () => {
	const validate = async (url: string, domainPolicy: { allow: string[]; deny: string[] }) =>
		(await import("./ssrf-protection.ts")).validateRemoteUrl(url, { lookup, domainPolicy });

	it("denies a listed domain and its subdomains before any DNS lookup", async () => {
		const policy = { allow: [], deny: ["evil.test"] };
		await expect(validate("https://cdn.evil.test/x", policy)).rejects.toThrow("Blocked hostname by fetch_content domain policy: cdn.evil.test");
		expect(lookup).not.toHaveBeenCalled();
	});

	it("matches whole labels, so a look-alike domain is not a subdomain", async () => {
		const policy = { allow: ["example.com"], deny: [] };
		await expect(validate("https://notexample.com/", policy)).rejects.toThrow("Hostname not allowed by fetch_content domain policy: notexample.com");
		expect((await validate("https://docs.example.com/", policy)).hostname).toBe("docs.example.com");
	});
});

describe("trusted environment proxy", () => {
	it("keeps IP literals and untrusted setups on direct connections", async () => {
		const { trustedEnvProxyFor } = await import("./ssrf-protection.ts");
		expect(trustedEnvProxyFor(new URL("http://93.184.216.34/"), true)).toBeNull();
		expect(trustedEnvProxyFor(new URL("http://[2606:4700::1111]/"), true)).toBeNull();
		expect(trustedEnvProxyFor(new URL("https://example.com/"), false)).toBeNull();
	});
});
