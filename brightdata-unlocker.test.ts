import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractWithBrightDataUnlocker } from "./brightdata-unlocker.ts";
import type { LookupAddress } from "./ssrf-protection.ts";

vi.mock("node:fs", () => ({ existsSync: () => false }));

const PUBLIC_ADDRESS: LookupAddress = { address: "93.184.216.34", family: 4 };
const LOOPBACK_ADDRESS: LookupAddress = { address: "127.0.0.1", family: 4 };
const OTHER_LOOPBACK_ADDRESS: LookupAddress = { address: "127.0.0.2", family: 4 };
const TARGET_URL = "https://target.test/";
const LOOPBACK_BASE = { allowRanges: ["127.0.0.1/32"], trustEnvProxy: false };

/** The fetched target always resolves publicly; `api` answers for every other hostname. */
function lookupWith(api: (hostname: string) => Promise<LookupAddress[]>) {
	return vi.fn(async (hostname: string) => hostname === "target.test" ? [PUBLIC_ADDRESS] : api(hostname));
}

let server: Server;
let port: number;
let received: Array<Pick<IncomingHttpHeaders, "host" | "authorization">>;

beforeEach(async () => {
	received = [];
	server = createServer((request, response) => {
		received.push({ host: request.headers.host, authorization: request.headers.authorization });
		if (request.headers.host?.startsWith("127.0.0.1")) {
			response.writeHead(307, { location: `http://rebound.test:${port}/request` }).end();
			return;
		}
		response.end("# Offline page");
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	port = (server.address() as AddressInfo).port;
	vi.stubEnv("BRIGHTDATA_API_KEY", "offline-secret");
	vi.stubEnv("BRIGHTDATA_UNLOCKER_ZONE", "offline_zone");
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

describe("Bright Data Unlocker API redirects", () => {
	it("blocks a base URL whose lookup rebinds after preflight, before the API key is sent", async () => {
		vi.stubEnv("BRIGHTDATA_BASE_URL", `https://api.test:${port}`);
		const apiLookups: LookupAddress[][] = [[PUBLIC_ADDRESS], [LOOPBACK_ADDRESS]];

		await expect(extractWithBrightDataUnlocker(TARGET_URL, undefined, { lookup: lookupWith(async () => apiLookups.shift() ?? []), ssrf: { allowRanges: [], trustEnvProxy: false } }))
			.rejects.toMatchObject({ cause: { message: "Blocked internal address for api.test: 127.0.0.1" } });
		expect(received).toEqual([]);
	});

	it("blocks a redirect target whose lookup rebinds after preflight", async () => {
		vi.stubEnv("BRIGHTDATA_BASE_URL", `http://127.0.0.1:${port}`);
		const reboundLookups: LookupAddress[][] = [[PUBLIC_ADDRESS], [OTHER_LOOPBACK_ADDRESS]];

		await expect(extractWithBrightDataUnlocker(TARGET_URL, undefined, { lookup: lookupWith(async () => reboundLookups.shift() ?? []), ssrf: LOOPBACK_BASE }))
			.rejects.toMatchObject({ cause: { message: "Blocked internal address for rebound.test: 127.0.0.2" } });
		expect(received).toEqual([{ host: `127.0.0.1:${port}`, authorization: "Bearer offline-secret" }]);
	});

	it("drops the API key on a cross-origin redirect", async () => {
		vi.stubEnv("BRIGHTDATA_BASE_URL", `http://127.0.0.1:${port}`);

		await extractWithBrightDataUnlocker(TARGET_URL, undefined, { lookup: lookupWith(async () => [LOOPBACK_ADDRESS]), ssrf: LOOPBACK_BASE });

		expect(received).toEqual([
			{ host: `127.0.0.1:${port}`, authorization: "Bearer offline-secret" },
			{ host: `rebound.test:${port}`, authorization: undefined },
		]);
	});
});
