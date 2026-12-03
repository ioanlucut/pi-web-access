import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LookupAddress } from "./ssrf-protection.ts";
import { fetchWithCredentialRedirects } from "./utils.ts";

const { mockLookup } = vi.hoisted(() => ({ mockLookup: vi.fn<(hostname: string) => Promise<LookupAddress[]>>() }));
vi.mock("node:dns/promises", () => ({ lookup: mockLookup }));
// web-search.json exempts only 127.0.0.1, so the test server is reachable on a cross-origin hop.
vi.mock("node:fs", () => ({
	existsSync: (path: string) => path.endsWith("web-search.json"),
	statSync: () => ({ mtimeMs: 1, size: 1 }),
	readFileSync: () => JSON.stringify({ ssrf: { allowRanges: ["127.0.0.1/32"] } }),
}));

const PUBLIC_ADDRESS: LookupAddress = { address: "93.184.216.34", family: 4 };
const LOOPBACK_ADDRESS: LookupAddress = { address: "127.0.0.1", family: 4 };
const OTHER_LOOPBACK_ADDRESS: LookupAddress = { address: "127.0.0.2", family: 4 };
const CREDENTIAL_INIT = { headers: { "x-api-key": "offline-secret" } };

let server: Server;
let port: number;
let received: Array<{ host: IncomingHttpHeaders["host"]; url?: string; apiKey: IncomingHttpHeaders["x-api-key"]; method?: string }>;
let methods: string[];

beforeEach(async () => {
	received = [];
	methods = [];
	server = createServer((request, response) => {
		methods.push(`${request.method} ${request.url}`);
		if (request.url === "/head") {
			response.writeHead(303, { location: "/head-next" }).end();
			return;
		}
		if (request.url === "/head-next") {
			response.end();
			return;
		}
		received.push({ host: request.headers.host, url: request.url, apiKey: request.headers["x-api-key"] });
		if (request.url?.startsWith("/loop")) {
			response.writeHead(307, { location: "/loop" }).end();
			return;
		}
		if (request.headers.host?.startsWith("127.0.0.1")) {
			response.writeHead(307, { location: `http://rebound.test:${port}/next?api_key=offline-secret&page=2` }).end();
			return;
		}
		response.end("served");
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	port = (server.address() as AddressInfo).port;
	// The configured endpoint keeps Pi's own transport; every other origin must carry the connection guard.
	vi.stubGlobal("fetch", ((nativeFetch: typeof fetch) => async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const target = new URL(String(input));
		if (!(init && "dispatcher" in init && init.dispatcher)) {
			if (target.hostname === "gateway.test") return new Response("gateway");
			if (target.host !== `127.0.0.1:${port}`) throw new Error("request sent without a connection guard");
		}
		return nativeFetch(input, init);
	})(globalThis.fetch));
});

afterEach(async () => {
	vi.unstubAllGlobals();
	mockLookup.mockReset();
	await new Promise(resolve => server.close(resolve));
});

describe("fetchWithCredentialRedirects", () => {
	it("reaches a configured API endpoint on a private network, as before the guard", async () => {
		mockLookup.mockResolvedValue([{ address: "10.20.30.40", family: 4 }]);

		const response = await fetchWithCredentialRedirects("https://gateway.test/v1/responses", CREDENTIAL_INIT, ["x-api-key"]);

		expect(await response.text()).toBe("gateway");
		expect(mockLookup).not.toHaveBeenCalled();
	});

	it("keeps HEAD on a 303 redirect", async () => {
		await fetchWithCredentialRedirects(`http://127.0.0.1:${port}/head`, { method: "HEAD" }, []);

		expect(methods).toEqual(["HEAD /head", "HEAD /head-next"]);
	});

	it("blocks a redirect target whose lookup rebinds after preflight", async () => {
		mockLookup.mockResolvedValueOnce([PUBLIC_ADDRESS]).mockResolvedValue([OTHER_LOOPBACK_ADDRESS]);

		await expect(fetchWithCredentialRedirects(`http://127.0.0.1:${port}/search`, CREDENTIAL_INIT, ["x-api-key"]))
			.rejects.toMatchObject({ cause: { message: "Blocked internal address for rebound.test: 127.0.0.2" } });
		expect(received).toEqual([{ host: `127.0.0.1:${port}`, url: "/search", apiKey: "offline-secret" }]);
	});

	it("drops the credential header and query parameter on a cross-origin redirect", async () => {
		mockLookup.mockResolvedValue([LOOPBACK_ADDRESS]);

		const response = await fetchWithCredentialRedirects(`http://127.0.0.1:${port}/search`, CREDENTIAL_INIT, ["x-api-key"], ["api_key"]);

		expect(await response.text()).toBe("served");
		expect(received).toEqual([
			{ host: `127.0.0.1:${port}`, url: "/search", apiKey: "offline-secret" },
			{ host: `rebound.test:${port}`, url: "/next?page=2", apiKey: undefined },
		]);
	});

	it("reports too many redirects without the credential query parameter", async () => {
		await expect(fetchWithCredentialRedirects(`http://127.0.0.1:${port}/loop?api_key=offline-secret`, CREDENTIAL_INIT, ["x-api-key"], ["api_key"]))
			.rejects.toMatchObject({ message: `Too many API redirects from http://127.0.0.1:${port}/loop` });
		expect(received).toHaveLength(6);
	});
});
