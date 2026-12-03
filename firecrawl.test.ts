import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { searchWithFirecrawl } from "./firecrawl.ts";
import type { LookupAddress } from "./ssrf-protection.ts";

vi.mock("node:fs", () => ({ existsSync: () => false }));

const PUBLIC_ADDRESS: LookupAddress = { address: "93.184.216.34", family: 4 };
const LOOPBACK_ADDRESS: LookupAddress = { address: "127.0.0.1", family: 4 };
const OTHER_LOOPBACK_ADDRESS: LookupAddress = { address: "127.0.0.2", family: 4 };
const NO_SSRF_EXEMPTIONS = { allowRanges: [], trustEnvProxy: false };

let server: Server;
let port: number;
let received: Array<Pick<IncomingHttpHeaders, "host" | "authorization">>;

beforeEach(async () => {
	received = [];
	server = createServer((request, response) => {
		received.push({ host: request.headers.host, authorization: request.headers.authorization });
		if (request.headers.host?.startsWith("127.0.0.1")) {
			response.writeHead(307, { location: `http://rebound.test:${port}/v2/search` }).end();
			return;
		}
		response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ success: true, data: [] }));
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	port = (server.address() as AddressInfo).port;
	vi.stubEnv("FIRECRAWL_API_KEY", "offline-secret");
	vi.stubEnv("FIRECRAWL_API_VERSION", "v2");
	// Fails like the old loop: a request without the connection guard would use real DNS.
	vi.stubGlobal("fetch", ((nativeFetch: typeof fetch) => async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		if (!(init && "dispatcher" in init && init.dispatcher)) throw new Error("request sent without a connection guard");
		return nativeFetch(input, init);
	})(globalThis.fetch));
});

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	await new Promise(resolve => server.close(resolve));
});

describe("Firecrawl API redirects", () => {
	it("blocks a base URL whose lookup rebinds after preflight, before the API key is sent", async () => {
		vi.stubEnv("FIRECRAWL_BASE_URL", `http://api.test:${port}`);
		const mockLookup = vi.fn<(hostname: string) => Promise<LookupAddress[]>>()
			.mockResolvedValueOnce([PUBLIC_ADDRESS])
			.mockResolvedValue([LOOPBACK_ADDRESS]);

		await expect(searchWithFirecrawl("offline", { lookup: mockLookup, ssrf: NO_SSRF_EXEMPTIONS }))
			.rejects.toMatchObject({ cause: { message: "Blocked internal address for api.test: 127.0.0.1" } });
		expect(received).toEqual([]);
	});

	it("blocks a redirect target whose lookup rebinds after preflight", async () => {
		vi.stubEnv("FIRECRAWL_BASE_URL", `http://127.0.0.1:${port}`);
		const reboundLookups: LookupAddress[][] = [[PUBLIC_ADDRESS], [OTHER_LOOPBACK_ADDRESS]];
		const mockLookup = vi.fn(async () => reboundLookups.shift() ?? []);

		await expect(searchWithFirecrawl("offline", { lookup: mockLookup, ssrf: NO_SSRF_EXEMPTIONS }))
			.rejects.toMatchObject({ cause: { message: "Blocked internal address for rebound.test: 127.0.0.2" } });
		expect(received).toEqual([{ host: `127.0.0.1:${port}`, authorization: "Bearer offline-secret" }]);
	});

	it("drops the API key on a cross-origin redirect", async () => {
		vi.stubEnv("FIRECRAWL_BASE_URL", `http://127.0.0.1:${port}`);

		await searchWithFirecrawl("offline", { lookup: async () => [LOOPBACK_ADDRESS], ssrf: { allowRanges: ["127.0.0.1/32"], trustEnvProxy: false } });

		expect(received).toEqual([
			{ host: `127.0.0.1:${port}`, authorization: "Bearer offline-secret" },
			{ host: `rebound.test:${port}`, authorization: undefined },
		]);
	});
});
