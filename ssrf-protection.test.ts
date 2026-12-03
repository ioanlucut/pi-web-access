import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import net, { type AddressInfo } from "node:net";
import tls from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent, EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { createGuardAgent, fetchRemoteUrl, validateRemoteUrl, type LookupAddress } from "./ssrf-protection.ts";

vi.mock("node:fs", () => ({ existsSync: () => false }));

const PUBLIC_ADDRESS: LookupAddress = { address: "93.184.216.34", family: 4 };
const LOOPBACK_ADDRESS: LookupAddress = { address: "127.0.0.1", family: 4 };
const OTHER_LOOPBACK_ADDRESS: LookupAddress = { address: "127.0.0.2", family: 4 };
const LOOPBACK_ONLY = ["127.0.0.1/32"];

let server: Server;
let port: number;
let receivedHosts: Array<IncomingHttpHeaders["host"]>;
let connections: number;

beforeEach(async () => {
	receivedHosts = [];
	connections = 0;
	server = createServer((request, response) => {
		receivedHosts.push(request.headers.host);
		if (request.url === "/redirect") {
			response.writeHead(302, { location: `http://rebound.test:${port}/target` }).end();
			return;
		}
		response.end("served");
	});
	server.on("connection", () => connections++);
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
	await new Promise(resolve => server.close(resolve));
});

/** Fails like the old transport: a request without a connection-bound guard would use real DNS. */
const mockGuardedFetch: typeof fetch = async (input, init) => {
	if (!(init && "dispatcher" in init && init.dispatcher)) throw new Error("request sent without a connection guard");
	return fetch(input, init);
};

describe("connection-bound SSRF validation", () => {
	it("connects to the validated address and keeps the hostname", async () => {
		const mockLookup = vi.fn(async () => [LOOPBACK_ADDRESS]);

		const response = await fetchRemoteUrl(`http://guarded.test:${port}/`, {}, { fetch: mockGuardedFetch, lookup: mockLookup, allowRanges: LOOPBACK_ONLY });

		expect(await response.text()).toBe("served");
		expect(receivedHosts).toEqual([`guarded.test:${port}`]);
		expect(mockLookup).toHaveBeenCalledTimes(2);
	});

	it("blocks a connection whose lookup rebinds to an internal address after preflight", async () => {
		const mockLookup = vi.fn<(hostname: string) => Promise<LookupAddress[]>>()
			.mockResolvedValueOnce([PUBLIC_ADDRESS])
			.mockResolvedValue([LOOPBACK_ADDRESS]);

		await expect(fetchRemoteUrl(`http://rebind.test:${port}/`, {}, { fetch: mockGuardedFetch, lookup: mockLookup }))
			.rejects.toMatchObject({ cause: { message: "Blocked internal address for rebind.test: 127.0.0.1" } });
		expect(receivedHosts).toEqual([]);
	});

	it("blocks a redirect target whose lookup rebinds to an internal address after preflight", async () => {
		const reboundLookups: LookupAddress[][] = [[PUBLIC_ADDRESS], [OTHER_LOOPBACK_ADDRESS]];
		const mockLookup = vi.fn(async (hostname: string) => hostname === "rebound.test" ? reboundLookups.shift() ?? [] : [LOOPBACK_ADDRESS]);

		await expect(fetchRemoteUrl(`http://origin.test:${port}/redirect`, {}, { fetch: mockGuardedFetch, lookup: mockLookup, allowRanges: LOOPBACK_ONLY }))
			.rejects.toMatchObject({ cause: { message: "Blocked internal address for rebound.test: 127.0.0.2" } });
		expect(receivedHosts).toEqual([`origin.test:${port}`]);
	});

	it("leaves name resolution to a trusted proxy", async () => {
		vi.stubEnv("HTTPS_PROXY", "http://proxy.invalid:8080");
		vi.stubEnv("NO_PROXY", "");
		const previousDispatcher = getGlobalDispatcher();
		setGlobalDispatcher(new EnvHttpProxyAgent());
		const mockLookup = vi.fn(async () => [LOOPBACK_ADDRESS]);
		const mockFetch = vi.fn<typeof fetch>(async () => new Response("proxied"));

		try {
			await fetchRemoteUrl("https://proxied.test/", {}, { fetch: mockFetch, lookup: mockLookup, trustEnvProxy: true });
		} finally {
			setGlobalDispatcher(previousDispatcher);
			vi.unstubAllEnvs();
		}

		expect(mockLookup).not.toHaveBeenCalled();
		expect(mockFetch.mock.calls[0][1]).not.toHaveProperty("dispatcher");
	});
});

describe("guard transport", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("connects with Pi's address-family attempt timeout", async () => {
		const connectSpy = vi.spyOn(net, "connect");

		await (await fetchRemoteUrl(`http://family.test:${port}/`, {}, { fetch: mockGuardedFetch, lookup: async () => [LOOPBACK_ADDRESS], allowRanges: LOOPBACK_ONLY })).text();

		expect(connectSpy).toHaveBeenCalledWith(expect.objectContaining({ autoSelectFamilyAttemptTimeout: 2_000 }));
	});

	it("offers only HTTP/1.1 over TLS, as Pi's dispatcher does", async () => {
		const tlsSpy = vi.spyOn(tls, "connect");

		// The test server speaks plain HTTP, so the handshake fails after the ALPN offer is made.
		await expect(fetchRemoteUrl(`https://alpn.test:${port}/`, {}, { fetch: mockGuardedFetch, lookup: async () => [LOOPBACK_ADDRESS], allowRanges: LOOPBACK_ONLY })).rejects.toThrow();

		expect(tlsSpy).toHaveBeenCalledWith(expect.objectContaining({ ALPNProtocols: ["http/1.1"] }));
	});

	it("reuses one socket for two sequential fetches to one origin", async () => {
		const options = { fetch: mockGuardedFetch, lookup: async () => [LOOPBACK_ADDRESS], allowRanges: LOOPBACK_ONLY };

		expect(await (await fetchRemoteUrl(`http://reuse.test:${port}/`, {}, options)).text()).toBe("served");
		// undici returns the socket to its pool one event-loop turn after the body ends.
		await new Promise(resolve => setImmediate(resolve));
		expect(await (await fetchRemoteUrl(`http://reuse.test:${port}/`, {}, options)).text()).toBe("served");

		expect(connections).toBe(1);
	});

	it("keeps each concurrent call's loopback option on its own connection", async () => {
		let releaseLoopback!: () => void;
		const otherCallFetching = new Promise<void>(resolve => { releaseLoopback = resolve; });
		// The loopback call connects only after the other call has set up its hop.
		const loopbackFetch: typeof fetch = async (input, init) => {
			await otherCallFetching;
			return mockGuardedFetch(input, init);
		};
		const otherFetch: typeof fetch = async (input, init) => {
			releaseLoopback();
			return mockGuardedFetch(input, init);
		};
		const rebindLookup = vi.fn<(hostname: string) => Promise<LookupAddress[]>>()
			.mockResolvedValueOnce([PUBLIC_ADDRESS])
			.mockResolvedValue([LOOPBACK_ADDRESS]);

		const [loopback, other] = await Promise.allSettled([
			fetchRemoteUrl(`http://localhost:${port}/`, {}, { fetch: loopbackFetch, lookup: async () => [LOOPBACK_ADDRESS], allowLoopback: true }),
			fetchRemoteUrl(`http://rebind.test:${port}/`, {}, { fetch: otherFetch, lookup: rebindLookup, allowLoopback: false }),
		]);

		expect(loopback.status === "fulfilled" && await loopback.value.text()).toBe("served");
		expect(other).toMatchObject({ status: "rejected", reason: { cause: { message: "Blocked internal address for rebind.test: 127.0.0.1" } } });
		expect(rebindLookup).toHaveBeenCalledTimes(2);
	});
});

describe("IPv6 address classification", () => {
	it.each([
		["IPv4-compatible loopback", "::127.0.0.1"],
		["NAT64 private IPv4", "64:ff9b::10.0.0.1"],
		["6to4 link-local IPv4", "2002:a9fe:a9fe::"],
		["multicast", "ff02::1"],
		["site-local", "fec0::1"],
	])("blocks %s %s", async (_form, address) => {
		await expect(validateRemoteUrl(`http://[${address}]/`)).rejects.toThrow("Blocked internal address");
	});

	it("allows NAT64 of a public IPv4", async () => {
		await expect(validateRemoteUrl("http://[64:ff9b::93.184.216.34]/")).resolves.toBeInstanceOf(URL);
	});
});

describe("guard pools", () => {
	async function dispatcherFor(options: Parameters<typeof fetchRemoteUrl>[2]): Promise<unknown> {
		const mockFetch = vi.fn<typeof fetch>(async () => new Response("ok"));
		await fetchRemoteUrl("https://pooled.test/", {}, { ...options, fetch: mockFetch });
		return (mockFetch.mock.calls[0][1] as { dispatcher?: unknown }).dispatcher;
	}

	it("reuses one pool for calls with the same connection rules", async () => {
		const lookup = async () => [PUBLIC_ADDRESS];
		expect(await dispatcherFor({ lookup })).toBe(await dispatcherFor({ lookup }));
	});

	it("never lets a socket opened under looser rules serve a stricter call", async () => {
		const lookup = async () => [PUBLIC_ADDRESS];
		const strict = await dispatcherFor({ lookup });
		expect(await dispatcherFor({ lookup, allowRanges: ["10.0.0.0/8"] })).not.toBe(strict);
		expect(await dispatcherFor({ lookup, allowLoopback: true })).not.toBe(strict);
	});

	it("does not crash on an error event from the agent, its pool, or its client", async () => {
		const agent = createGuardAgent();
		const response = await agent.request({ origin: `http://127.0.0.1:${port}`, path: "/", method: "GET" });
		await response.body.text();
		// undici keeps its pools and clients under a symbol-keyed field named "clients".
		const clientsOf = (dispatcher: object): unknown => {
			const key = Object.getOwnPropertySymbols(dispatcher).find((symbol) => symbol.description === "clients");
			return key ? (dispatcher as Record<symbol, unknown>)[key] : undefined;
		};
		const pools = [...(clientsOf(agent) as Map<string, object>).values()];
		const clients = pools.flatMap((pool) => clientsOf(pool) as object[]);
		expect(pools.length).toBeGreaterThan(0);
		expect(clients.length).toBeGreaterThan(0);
		for (const emitter of [agent, ...pools, ...clients] as Array<{ emit(event: string, error: Error): boolean }>) {
			expect(() => emitter.emit("error", new Error("socket reset"))).not.toThrow();
		}
		await agent.close();
	});

	it("keeps calls with different lookups on different pools", async () => {
		const first = async () => [PUBLIC_ADDRESS];
		const second = async () => [PUBLIC_ADDRESS];
		expect(await dispatcherFor({ lookup: first })).not.toBe(await dispatcherFor({ lookup: second }));
	});
});

describe("environment proxy transport", () => {
	const PROXY_VARS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];
	let previousDispatcher: ReturnType<typeof getGlobalDispatcher>;

	beforeEach(() => {
		// Unset, not empty: undici treats an empty lowercase variable as set and stops looking at the uppercase one.
		for (const name of PROXY_VARS) vi.stubEnv(name, undefined);
		previousDispatcher = getGlobalDispatcher();
		// Pi installs this global dispatcher at startup; the standalone MCP process does not.
		setGlobalDispatcher(new EnvHttpProxyAgent());
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		setGlobalDispatcher(previousDispatcher);
	});

	async function dispatcherOf(url: string): Promise<unknown> {
		const mockFetch = vi.fn<typeof fetch>(async () => new Response("ok"));
		await fetchRemoteUrl(url, {}, { fetch: mockFetch, lookup: async () => [PUBLIC_ADDRESS], trustEnvProxy: false });
		return (mockFetch.mock.calls[0][1] as { dispatcher?: unknown }).dispatcher;
	}

	it("leaves the request to Pi's global proxy dispatcher when an environment proxy carries it", async () => {
		vi.stubEnv("HTTPS_PROXY", "http://proxy.invalid:8080");

		expect(await dispatcherOf("https://proxied.test/")).toBeUndefined();
	});

	it("recognizes Pi's bundled proxy dispatcher, whose class the bundler renames", async () => {
		setGlobalDispatcher(new (class EnvHttpProxyAgent2 extends EnvHttpProxyAgent {})());
		vi.stubEnv("HTTPS_PROXY", "http://proxy.invalid:8080");

		expect(await dispatcherOf("https://proxied.test/")).toBeUndefined();
	});

	it("attaches the guard dispatcher when NO_PROXY sends the host direct", async () => {
		vi.stubEnv("HTTPS_PROXY", "http://proxy.invalid:8080");
		vi.stubEnv("NO_PROXY", ".test");

		expect(await dispatcherOf("https://proxied.test/")).toBeDefined();
	});

	it("attaches the guard dispatcher without an environment proxy", async () => {
		expect(await dispatcherOf("https://direct.test/")).toBeDefined();
	});

	it("attaches the guard dispatcher when only ALL_PROXY is set, which Pi's dispatcher ignores", async () => {
		vi.stubEnv("ALL_PROXY", "http://proxy.invalid:8080");

		expect(await dispatcherOf("https://direct.test/")).toBeDefined();
	});

	it("attaches the guard dispatcher when no environment proxy dispatcher is installed", async () => {
		setGlobalDispatcher(new Agent());
		vi.stubEnv("HTTPS_PROXY", "http://proxy.invalid:8080");

		expect(await dispatcherOf("https://direct.test/")).toBeDefined();
	});

	it("attaches the guard dispatcher for a host listed after whitespace in no_proxy", async () => {
		vi.stubEnv("https_proxy", "http://proxy.invalid:8080");
		vi.stubEnv("no_proxy", "example.com other.test");

		expect(await dispatcherOf("https://other.test/")).toBeDefined();
	});

	it("uses an empty lowercase no_proxy before the uppercase one, as undici does", async () => {
		vi.stubEnv("HTTPS_PROXY", "http://proxy.invalid:8080");
		vi.stubEnv("no_proxy", "");
		vi.stubEnv("NO_PROXY", ".test");

		expect(await dispatcherOf("https://proxied.test/")).toBeUndefined();
	});

	it("attaches the guard dispatcher when an empty lowercase https_proxy hides the uppercase one", async () => {
		vi.stubEnv("https_proxy", "");
		vi.stubEnv("HTTPS_PROXY", "http://proxy.invalid:8080");

		expect(await dispatcherOf("https://direct.test/")).toBeDefined();
	});

	it("attaches the guard dispatcher for a NO_PROXY entry with a matching port", async () => {
		vi.stubEnv("HTTPS_PROXY", "http://proxy.invalid:8080");
		vi.stubEnv("NO_PROXY", "direct.test:443");

		expect(await dispatcherOf("https://direct.test/")).toBeDefined();
	});

	it("leaves a NO_PROXY entry with another port to the proxy", async () => {
		vi.stubEnv("HTTPS_PROXY", "http://proxy.invalid:8080");
		vi.stubEnv("NO_PROXY", "proxied.test:8443");

		expect(await dispatcherOf("https://proxied.test/")).toBeUndefined();
	});

	it("attaches the guard dispatcher when the proxy variable is not a valid URL", async () => {
		vi.stubEnv("HTTPS_PROXY", "not a url");

		expect(await dispatcherOf("https://direct.test/")).toBeDefined();
	});
});
