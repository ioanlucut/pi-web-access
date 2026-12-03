import { AsyncLocalStorage } from "node:async_hooks";
import { lookup as dnsLookup } from "node:dns/promises";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import net, { type LookupFunction } from "node:net";
import { Agent, Client, Dispatcher1Wrapper, getGlobalDispatcher, Pool } from "undici";
import { parseConfigJson } from "./config-json.ts";
import { getActiveProxy, getWebSearchConfigPath, hasScopedProxyDecision, isProxyBypassedUrl, loadConfiguredProxy, normalizeProxyUrl } from "./utils.ts";

const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const LOOPBACK_ALLOW_RANGES = ["127.0.0.0/8", "::1", "::ffff:127.0.0.0/104"];
// Proxy schemes where the proxy, not curl, resolves the target hostname.
const REMOTE_DNS_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks4a:", "socks5h:"]);

export type LookupAddress = { address: string; family: number };
export type Lookup = (hostname: string) => Promise<LookupAddress[]>;
type Fetch = typeof fetch;

const WEB_SEARCH_CONFIG_PATH = getWebSearchConfigPath();

let cachedConfigRoot: { signature: string; value: Record<string, unknown> | null } | null = null;

function loadConfigRoot(): Record<string, unknown> | null {
	if (!existsSync(WEB_SEARCH_CONFIG_PATH)) return null;

	let signature: string;
	try {
		const stat = statSync(WEB_SEARCH_CONFIG_PATH);
		signature = `${stat.mtimeMs}:${stat.size}`;
	} catch {
		return null;
	}

	if (cachedConfigRoot?.signature === signature) return cachedConfigRoot.value;

	let raw: string;
	try {
		raw = readFileSync(WEB_SEARCH_CONFIG_PATH, "utf-8");
	} catch {
		// Do not memoize read failures: a chmod fix changes neither mtime nor size,
		// so a cached failure would permanently fail-open the domain policy.
		return null;
	}

	const parsed = parseConfigJson(raw, WEB_SEARCH_CONFIG_PATH);

	const value = parsed && typeof parsed === "object" && !Array.isArray(parsed)
		? parsed as Record<string, unknown>
		: null;
	cachedConfigRoot = { signature, value };
	return value;
}

export interface SsrfConfig {
	allowRanges: string[];
	trustEnvProxy: boolean;
}

export interface DomainPolicy {
	allow: string[];
	deny: string[];
}

const DEFAULT_DOMAIN_POLICY: DomainPolicy = { allow: [], deny: [] };

export type RedirectPolicy = "same-origin";

function loadFetchContentConfig(): Record<string, unknown> | undefined {
	const parsed = loadConfigRoot();
	if (!parsed) return undefined;
	const fetchContent = parsed.fetchContent;
	if (fetchContent === undefined || fetchContent === null) return undefined;
	if (typeof fetchContent !== "object" || Array.isArray(fetchContent)) {
		throw new Error(`fetchContent in ${WEB_SEARCH_CONFIG_PATH} must be an object`);
	}
	return fetchContent as Record<string, unknown>;
}

export function loadFetchContentRedirectPolicy(): RedirectPolicy | undefined {
	const redirects = loadFetchContentConfig()?.redirects;
	if (redirects === undefined || redirects === null) return undefined;
	if (redirects !== "same-origin") {
		throw new Error(`fetchContent.redirects in ${WEB_SEARCH_CONFIG_PATH} must be "same-origin"`);
	}
	return redirects;
}

const DEFAULT_FETCH_CONTENT_USER_AGENT = "OpenAI File Downloader, XaiImageApiFetch/1.0";

export function loadFetchContentUserAgent(): string {
	return loadConfiguredFetchContentUserAgent() ?? DEFAULT_FETCH_CONTENT_USER_AGENT;
}

/** fetchContent.userAgent when it is set, without the default. */
export function loadConfiguredFetchContentUserAgent(): string | undefined {
	const userAgent = loadFetchContentConfig()?.userAgent;
	if (userAgent === undefined || userAgent === null) return undefined;
	if (typeof userAgent !== "string" || userAgent.trim().length === 0 || !/^[\t\x20-\x7e]+$/.test(userAgent)) {
		throw new Error(`fetchContent.userAgent in ${WEB_SEARCH_CONFIG_PATH} must be a non-empty string of printable ASCII characters`);
	}
	return userAgent.trim();
}

/** fetchContent.curl as an executable plus leading arguments, or null to use Node's fetch. */
export function loadFetchContentCurl(): string[] | null {
	const curl = loadFetchContentConfig()?.curl;
	if (curl === undefined || curl === null) return null;
	const command: unknown[] | null = typeof curl === "string" ? [curl] : Array.isArray(curl) ? curl : null;
	if (!command || command.length === 0 || command.some((part) => typeof part !== "string" || part.trim().length === 0 || part.includes("\0"))) {
		throw new Error(`fetchContent.curl in ${WEB_SEARCH_CONFIG_PATH} must be a command name or path, or a non-empty array of a command and its arguments`);
	}
	return command.map((part) => (part as string).trim());
}

export function loadFetchContentDomainPolicy(): DomainPolicy {
	const policy = loadFetchContentConfig()?.domainPolicy;
	if (policy === undefined || policy === null) return { ...DEFAULT_DOMAIN_POLICY };
	if (typeof policy !== "object" || Array.isArray(policy)) {
		throw new Error(`fetchContent.domainPolicy in ${WEB_SEARCH_CONFIG_PATH} must be an object`);
	}
	const config = policy as { allow?: unknown; deny?: unknown };
	return {
		allow: parseDomainEntries(config.allow, "allow"),
		deny: parseDomainEntries(config.deny, "deny"),
	};
}

function parseDomainEntries(value: unknown, field: "allow" | "deny"): string[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) {
		throw new Error(`fetchContent.domainPolicy.${field} in ${WEB_SEARCH_CONFIG_PATH} must be an array of hostnames`);
	}
	return value.map((entry, index) => {
		if (typeof entry !== "string") {
			throw new Error(`fetchContent.domainPolicy.${field} in ${WEB_SEARCH_CONFIG_PATH} must contain only hostnames; entry ${index + 1} is ${typeof entry}`);
		}
		const hostname = normalizeDomainEntry(entry);
		if (!hostname) {
			throw new Error(`fetchContent.domainPolicy.${field} in ${WEB_SEARCH_CONFIG_PATH} contains an invalid hostname: ${JSON.stringify(entry)}`);
		}
		return hostname;
	});
}

function normalizeDomainEntry(entry: string): string | null {
	const hostname = normalizeHostname(entry.trim());
	if (!hostname || /\s|[\\/?:#@]/.test(hostname)) return null;
	if (net.isIP(hostname)) return hostname;
	if (hostname.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(hostname)) return null;
	return hostname;
}

export function loadSsrfConfig(): SsrfConfig {
	const parsed = loadConfigRoot();
	if (!parsed) return { allowRanges: [], trustEnvProxy: false };
	const ssrf = parsed.ssrf;
	if (ssrf === undefined || ssrf === null) return { allowRanges: [], trustEnvProxy: false };
	if (typeof ssrf !== "object" || Array.isArray(ssrf)) {
		throw new Error(`ssrf in ${WEB_SEARCH_CONFIG_PATH} must be an object`);
	}
	const config = ssrf as { allowRanges?: unknown; trustEnvProxy?: unknown };
	if (config.allowRanges !== undefined && config.allowRanges !== null && !Array.isArray(config.allowRanges)) {
		throw new Error(`ssrf.allowRanges in ${WEB_SEARCH_CONFIG_PATH} must be an array of CIDR strings`);
	}
	if (config.trustEnvProxy !== undefined && typeof config.trustEnvProxy !== "boolean") {
		throw new Error(`ssrf.trustEnvProxy in ${WEB_SEARCH_CONFIG_PATH} must be a boolean`);
	}
	const allowRangesValue: unknown[] = Array.isArray(config.allowRanges) ? config.allowRanges : [];
	const allowRanges = allowRangesValue.map((entry, index) => {
		if (typeof entry !== "string") {
			throw new Error(`ssrf.allowRanges in ${WEB_SEARCH_CONFIG_PATH} must contain only CIDR strings; entry ${index + 1} is ${typeof entry}`);
		}
		return entry.trim();
	}).filter(Boolean);
	parseAllowRanges(allowRanges);
	return { allowRanges, trustEnvProxy: config.trustEnvProxy === true };
}

interface ValidationOptions {
	lookup?: Lookup;
	/** Optional hostname policy for fetch_content target URLs. */
	domainPolicy?: DomainPolicy;
	/**
	 * CIDR ranges (e.g. "198.18.0.0/15") to exempt from the SSRF guard.
	 * Useful when a host runs a TUN/fake-IP proxy (Surge, Clash, Mihomo, ...)
	 * that resolves public domains into a reserved range. Entries are validated
	 * strictly; an invalid entry throws so misconfiguration is not silent.
	 */
	allowRanges?: string[];
	/**
	 * When true, let the proxy carrying the request resolve hostnames instead of
	 * performing local DNS lookups: an HTTP(S) proxy from the environment, or the
	 * `proxy` configured in web-search.json. A different per-call proxy never
	 * qualifies. Literal IPs and localhost remain blocked, and NO_PROXY hosts still
	 * use the local SSRF preflight. This does not configure proxy transport.
	 * Through any proxy the proxy resolves the hostname again, so the connection-bound
	 * address check in fetchRemoteUrl cannot apply; only the preflight does.
	 */
	trustEnvProxy?: boolean;
	/** Proxy pinned on the request via `__proxy`; defaults to the scoped proxy, like the transport. */
	proxy?: string;
	/** Allow loopback URLs for explicit provider base endpoints, not fetched targets. */
	allowLoopback?: boolean;
}

/** Parsed entry from `allowRanges`: a network address (4 or 16 bytes) + prefix length. */
interface ParsedCidr {
	bytes: Uint8Array;
	prefix: number;
}

interface RedirectRequestInitArgs {
	from: URL;
	/** The URL requested next; a caller may remove credential query parameters from it. */
	to: URL;
	init: RequestInit;
	response: Response;
}

interface FetchRemoteOptions extends ValidationOptions {
	fetch?: Fetch;
	maxRedirects?: number;
	onRedirect?: (args: RedirectRequestInitArgs) => RequestInit | Promise<RequestInit>;
	/** "same-origin" refuses any redirect that leaves the original URL's origin. */
	redirects?: RedirectPolicy;
	/**
	 * Trust the origin of `url` itself: it is an operator-configured API endpoint, sent as before through
	 * Pi's own transport and allowed on private networks. Every other origin a redirect reaches is checked.
	 */
	trustConfiguredOrigin?: boolean;
}

async function defaultLookup(hostname: string): Promise<LookupAddress[]> {
	return dnsLookup(hostname, { all: true, verbatim: true });
}

export async function validateRemoteUrl(rawUrl: string | URL, options: ValidationOptions = {}): Promise<URL> {
	return (await validateRemoteTarget(rawUrl, options)).url;
}

interface ValidatedTarget {
	url: URL;
	/** The trusted proxy resolves the hostname, so no local address can be bound to the connection. */
	proxyResolved: boolean;
}

async function validateRemoteTarget(rawUrl: string | URL, options: ValidationOptions): Promise<ValidatedTarget> {
	const url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
	const target = { url, proxyResolved: false };
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("Only HTTP and HTTPS URLs can be fetched remotely");
	}

	const hostname = normalizeHostname(url.hostname);
	if (!hostname) throw new Error("URL must include a hostname");
	if (hostname === "localhost") {
		if (options.allowLoopback === true) return target;
		throw new Error(`Blocked internal hostname: ${hostname}`);
	}
	if (hostname.endsWith(".localhost")) {
		throw new Error(`Blocked internal hostname: ${hostname}`);
	}

	const allowRanges = parseAllowRanges(options.allowRanges);
	assertDomainPolicy(hostname, options.domainPolicy);

	if (net.isIP(hostname)) {
		const addressAllowRanges = options.allowLoopback === true
			? [...allowRanges, ...parseAllowRanges(LOOPBACK_ALLOW_RANGES)]
			: allowRanges;
		assertPublicAddress(hostname, hostname, addressAllowRanges);
		return target;
	}

	const trustProxy = options.trustEnvProxy === true;
	const proxy = options.proxy !== undefined
		? normalizeProxyUrl(options.proxy, "proxy")
		: hasScopedProxyDecision() ? getActiveProxy() : undefined;
	if (proxy === undefined ? shouldTrustEnvProxy(url, trustProxy) : trustProxy && isConfiguredRemoteDnsProxy(url, proxy)) return { url, proxyResolved: true };

	let addresses: LookupAddress[];
	try {
		addresses = await (options.lookup ?? defaultLookup)(hostname);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		const hint = !trustProxy && proxy && isConfiguredRemoteDnsProxy(url, proxy)
			? ". If your configured proxy resolves hostnames, set ssrf.trustEnvProxy to true in web-search.json."
			: "";
		throw new Error(`Failed to resolve ${hostname}: ${message}${hint}`);
	}

	if (addresses.length === 0) throw new Error(`Failed to resolve ${hostname}: no addresses returned`);
	for (const { address } of addresses) {
		assertPublicAddress(address, hostname, allowRanges);
	}
	return target;
}

/**
 * Connector lookup that repeats the address check on the addresses the socket actually
 * connects to, so a DNS answer cannot change between preflight and connection. The URL
 * hostname still drives the Host header, SNI, and certificate verification.
 */
function createGuardedLookup(getOptions: () => ValidationOptions): LookupFunction {
	return (hostname, lookupOptions, callback) => {
		const options = getOptions();
		const normalized = normalizeHostname(hostname);
		const allowRanges = parseAllowRanges(normalized === "localhost" && options.allowLoopback === true
			? [...(options.allowRanges ?? []), ...LOOPBACK_ALLOW_RANGES]
			: options.allowRanges);
		const family = lookupOptions.family === "IPv4" ? 4 : lookupOptions.family === "IPv6" ? 6 : lookupOptions.family;
		(options.lookup ?? defaultLookup)(normalized).then((resolved) => {
			const addresses = resolved.filter((address) => family !== 4 && family !== 6 || address.family === family);
			if (addresses.length === 0) throw new Error(`Failed to resolve ${normalized}: no addresses returned`);
			for (const { address } of addresses) assertPublicAddress(address, normalized, allowRanges);
			return addresses;
		}).then(
			(addresses) => lookupOptions.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family),
			(err: unknown) => callback(err instanceof Error ? err : new Error(String(err)), ""),
		);
	};
}

/** Validation options of the hop whose request opens a connection; per async context, so concurrent calls do not mix. */
const hopScope = new AsyncLocalStorage<ValidationOptions>();

/**
 * One guard per set of connection rules, so keep-alive sockets are reused across calls but a socket opened
 * under permissive rules (allowRanges, allowLoopback, a custom lookup) never serves a stricter call. Its
 * transport settings mirror Pi's global dispatcher (pi-coding-agent dist/core/http-dispatcher.js). A
 * connection opened outside any hop scope is checked with the strict defaults.
 */
const guardDispatchers = new Map<string, Dispatcher1Wrapper>();
const lookupIds = new WeakMap<Lookup, number>();
let nextLookupId = 1;

function ignoreErrors<T extends object>(dispatcher: T): T {
	EventEmitter.prototype.on.call(dispatcher, "error", () => {});
	return dispatcher;
}

/** The guard transport, exported for tests: Pi-equivalent settings, guarded lookup, error listeners on every pool and client. */
export function createGuardAgent(): Agent {
	return ignoreErrors(new Agent({
		allowH2: false, // Pi sends HTTP/1.1 only
		connect: {
			autoSelectFamilyAttemptTimeout: 2_000, // Pi: Node's 250 ms default drops valid attempts on high-latency routes
			lookup: createGuardedLookup(() => hopScope.getStore() ?? {}),
		},
		// Same as Pi: every pool and client gets an error listener, so a socket error on an idle connection cannot crash the process.
		factory: (origin, options: Pool.Options) => options.connections === 1
			? ignoreErrors(new Client(origin, options))
			: ignoreErrors(new Pool(origin, { ...options, factory: (poolOrigin, clientOptions) => ignoreErrors(new Client(poolOrigin, clientOptions)) })),
	}));
}

function guardDispatcherFor(options: ValidationOptions): Dispatcher1Wrapper {
	let lookupId = 0;
	if (options.lookup) {
		lookupId = lookupIds.get(options.lookup) ?? nextLookupId++;
		lookupIds.set(options.lookup, lookupId);
	}
	const key = JSON.stringify([[...(options.allowRanges ?? [])].sort(), options.allowLoopback === true, lookupId]);
	let guard = guardDispatchers.get(key);
	if (!guard) {
		guard = new Dispatcher1Wrapper(createGuardAgent());
		guardDispatchers.set(key, guard);
	}
	return guard;
}

export async function fetchRemoteUrl(
	url: string | URL,
	init: RequestInit = {},
	options: FetchRemoteOptions = {},
): Promise<Response> {
	const fetchImpl = options.fetch ?? fetch;
	const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
	const configuredOrigin = new URL(url).origin;
	const isTrusted = (target: URL) => options.trustConfiguredOrigin === true && target.origin === configuredOrigin;
	// A trusted origin skips validation; proxyResolved leaves it on Pi's transport, without the guard.
	const resolveTarget = async (target: string | URL, hop: ValidationOptions): Promise<ValidatedTarget> =>
		isTrusted(new URL(target)) ? { url: new URL(target), proxyResolved: true } : validateRemoteTarget(target, hop);
	let target = await resolveTarget(url, options);
	let current = target.url;
	let requestInit = init;
	let hopOptions: ValidationOptions = options;
	// Direct connections resolve again inside the connector and re-check those addresses.
	// A proxy transport (the curl proxy wrapper, or a trusted proxy that resolves names)
	// ignores this dispatcher: the proxy resolves the hostname itself, so only the
	// preflight above applies and the proxy's own egress policy covers the connection.
	// An environment proxy (Pi's global EnvHttpProxyAgent) gets no dispatcher either, so
	// the request still goes through it; that proxy resolves names, same limit as above.
	for (let redirects = 0; redirects <= maxRedirects; redirects++) {
		const hopInit: RequestInit & { dispatcher?: Dispatcher1Wrapper } = { ...requestInit, redirect: "manual" };
		if (!target.proxyResolved && !isEnvProxied(current)) hopInit.dispatcher = guardDispatcherFor(hopOptions);
		const response = await hopScope.run(hopOptions, () => fetchImpl(current, hopInit));
		if (!REDIRECT_STATUSES.has(response.status)) return response;

		const location = response.headers.get("location");
		if (!location) return response;
		if (redirects === maxRedirects) throw new Error(`Too many redirects fetching ${current.toString()}`);

		const from = current;
		const next = new URL(location, current);
		if (options.redirects === "same-origin" && next.origin !== configuredOrigin) {
			throw new Error(`Refused cross-origin redirect by fetch_content redirect policy: ${configuredOrigin} -> ${next.origin}`);
		}
		// allowLoopback exempts an explicitly configured endpoint, never a redirect target: a loopback
		// base must not be able to pivot the request onto a different loopback origin.
		hopOptions = next.origin === configuredOrigin ? options : { ...options, allowLoopback: false };
		target = await resolveTarget(next, hopOptions);
		current = target.url;
		const method = requestInit.method?.toUpperCase();
		if ((response.status === 303 && method !== "HEAD") || ((response.status === 301 || response.status === 302) && method === "POST")) {
			const { body: _body, ...nextInit } = requestInit;
			requestInit = { ...nextInit, method: "GET" };
		}
		if (options.onRedirect) requestInit = await options.onRedirect({ from, to: current, init: requestInit, response });
	}

	throw new Error(`Too many redirects fetching ${current.toString()}`);
}

function normalizeHostname(hostname: string): string {
	return hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function assertDomainPolicy(hostname: string, policy?: DomainPolicy): void {
	if (!policy) return;
	if (policy.deny.some((entry) => domainMatches(hostname, entry))) {
		throw new Error(`Blocked hostname by fetch_content domain policy: ${hostname}`);
	}
	if (policy.allow.length > 0 && !policy.allow.some((entry) => domainMatches(hostname, entry))) {
		throw new Error(`Hostname not allowed by fetch_content domain policy: ${hostname}`);
	}
}

function domainMatches(hostname: string, entry: string): boolean {
	return hostname === entry || hostname.endsWith(`.${entry}`);
}

const DEFAULT_PORTS: Record<string, number> = { "http:": 80, "https:": 443 };

/** Port of undici's EnvHttpProxyAgent NO_PROXY rules (env-http-proxy-agent.js), so the guard and Pi's dispatcher agree. */
function undiciBypassesProxy(url: URL): boolean {
	const noProxy = process.env.no_proxy ?? process.env.NO_PROXY ?? "";
	if (!noProxy) return false;
	if (noProxy === "*") return true;
	let hostname = url.host.replace(/:\d*$/, "").replace(/^\[(.+)\]$/, "$1").toLowerCase();
	if (hostname.length > 1 && hostname.endsWith(".")) hostname = hostname.slice(0, -1);
	const port = Number.parseInt(url.port, 10) || DEFAULT_PORTS[url.protocol] || 0;
	return noProxy.split(/[,\s]/).some(entry => {
		if (!entry) return false;
		const bracketed = entry.match(/^\[(.+)\]:(\d+)$/);
		let entryHost: string;
		let entryPort = 0;
		if (bracketed) {
			entryHost = bracketed[1];
			entryPort = Number.parseInt(bracketed[2], 10);
		} else {
			const unbracketed = entry.replace(/^\[(.+)\]$/, "$1");
			const parsed = (unbracketed.match(/:/g) ?? []).length === 1 && unbracketed.match(/^(.+):(\d+)$/);
			entryHost = parsed ? parsed[1] : unbracketed;
			entryPort = parsed ? Number.parseInt(parsed[2], 10) : 0;
		}
		entryHost = entryHost.replace(/^\*?\./, "").replace(/^(.+)\.$/, "$1").toLowerCase();
		if (entryPort && entryPort !== port) return false;
		return hostname === entryHost || hostname.endsWith(`.${entryHost}`);
	});
}

function shouldTrustEnvProxy(url: URL, enabled: boolean): boolean {
	return enabled && isEnvProxied(url);
}

/** The proxy Pi's global EnvHttpProxyAgent sends this URL through, which then resolves the name itself, or null. */
function envProxyFor(url: URL): string | null {
	// Brand check: Pi's undici copy is not this module's copy, so instanceof fails, and Pi's bundle renames
	// the class (EnvHttpProxyAgent2). Only EnvHttpProxyAgent owns undici's "no proxy agent" symbol property.
	const dispatcher = getGlobalDispatcher();
	if (!dispatcher || !Object.getOwnPropertySymbols(dispatcher).some(symbol => symbol.description === "no proxy agent")) return null;
	// The same variables and order as EnvHttpProxyAgent: lowercase first, an empty value counts as set, ALL_PROXY is ignored.
	const httpProxy = process.env.http_proxy ?? process.env.HTTP_PROXY;
	const httpsProxy = process.env.https_proxy ?? process.env.HTTPS_PROXY;
	const proxy = url.protocol === "https:" ? httpsProxy || httpProxy : httpProxy;
	if (!proxy) return null;
	try {
		const proxyUrl = new URL(proxy);
		if ((proxyUrl.protocol !== "http:" && proxyUrl.protocol !== "https:") || !proxyUrl.hostname) return null;
	} catch {
		return null; // Invalid proxy env vars must not weaken local DNS SSRF checks.
	}
	return undiciBypassesProxy(url) ? null : proxy;
}

function isEnvProxied(url: URL): boolean {
	return envProxyFor(url) !== null;
}

/** The env proxy validateRemoteUrl trusts to resolve this URL instead of checking DNS locally, or null.
 * A fetch that skipped the local check because of it must connect through it. */
export function trustedEnvProxyFor(url: URL, trustEnvProxy: boolean): string | null {
	// IP literals are always checked locally, so they keep connecting directly.
	if (net.isIP(normalizeHostname(url.hostname))) return null;
	return trustEnvProxy ? envProxyFor(url) : null;
}

/** Only the operator's configured proxy qualifies: a model-supplied per-call proxy must not skip DNS validation. */
function isConfiguredRemoteDnsProxy(url: URL, proxy: string | null): boolean {
	return proxy !== null &&
		REMOTE_DNS_PROXY_PROTOCOLS.has(new URL(proxy).protocol) &&
		!isProxyBypassedUrl(url) &&
		proxy === loadConfiguredProxy();
}

function assertPublicAddress(address: string, hostname: string, allowRanges: ParsedCidr[] = []): void {
	const normalized = normalizeHostname(address);
	const ipVersion = net.isIP(normalized);
	if (ipVersion === 0) throw new Error(`Resolved non-IP address for ${hostname}: ${address}`);
	// Explicitly-allowed ranges bypass the private/reserved checks below. This lets
	// users exempt synthetic ranges produced by TUN/fake-IP proxies (e.g. 198.18/15).
	if (isInAllowedRange(normalized, ipVersion, allowRanges)) return;
	if (ipVersion === 4 && isBlockedIPv4(normalized)) {
		const hint = isFakeIpProxyAddress(normalized)
			? '. This address is in 198.18.0.0/15, commonly used by TUN/fake-IP proxies. If that matches your setup, configure ssrf.allowRanges with ["198.18.0.0/15"] in web-search.json.'
			: "";
		throw new Error(`Blocked internal address for ${hostname}: ${normalized}${hint}`);
	}
	if (ipVersion === 6 && isBlockedIPv6(normalized)) {
		throw new Error(`Blocked internal address for ${hostname}: ${normalized}`);
	}
}

function isFakeIpProxyAddress(address: string): boolean {
	const [a, b] = address.split(".").map(part => Number(part));
	return a === 198 && (b === 18 || b === 19);
}

function isBlockedIPv4(address: string): boolean {
	const parts = address.split(".").map(part => Number(part));
	if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true;
	const [a, b] = parts;
	return a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		isFakeIpProxyAddress(address) ||
		a >= 224;
}

function isBlockedIPv6(address: string): boolean {
	const groups = parseIPv6(address);
	if (!groups) return true;

	const first = groups[0];
	if (groups.every(group => group === 0)) return true;
	if (groups.slice(0, 7).every(group => group === 0) && groups[7] === 1) return true;
	if ((first & 0xfe00) === 0xfc00) return true;
	if ((first & 0xffc0) === 0xfe80) return true;

	const isMappedIPv4 = groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff;
	if (isMappedIPv4) {
		const ipv4 = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");
		return isBlockedIPv4(ipv4);
	}

	const embeddedIPv4 = (high: number, low: number) => [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
	if (groups.slice(0, 6).every(group => group === 0)) return isBlockedIPv4(embeddedIPv4(groups[6], groups[7])); // IPv4-compatible ::a.b.c.d
	if (first === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every(group => group === 0)) {
		return isBlockedIPv4(embeddedIPv4(groups[6], groups[7])); // NAT64 64:ff9b::/96
	}
	if (first === 0x2002) return isBlockedIPv4(embeddedIPv4(groups[1], groups[2])); // 6to4 2002::/16
	if ((first & 0xff00) === 0xff00) return true; // multicast ff00::/8
	if ((first & 0xffc0) === 0xfec0) return true; // site-local fec0::/10

	return false;
}

function parseIPv6(address: string): number[] | null {
	if (address.includes(".")) {
		const lastColon = address.lastIndexOf(":");
		const ipv4 = address.slice(lastColon + 1);
		if (net.isIP(ipv4) !== 4) return null;
		const octets = ipv4.split(".").map(part => Number(part));
		address = `${address.slice(0, lastColon)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
	}

	const pieces = address.split("::");
	if (pieces.length > 2) return null;

	const left = pieces[0] ? pieces[0].split(":") : [];
	const right = pieces.length === 2 && pieces[1] ? pieces[1].split(":") : [];
	const missing = 8 - left.length - right.length;
	if (pieces.length === 1 && missing !== 0) return null;
	if (pieces.length === 2 && missing < 0) return null;

	const groups = [...left, ...Array(missing).fill("0"), ...right].map(part => {
		if (!/^[0-9a-f]{1,4}$/i.test(part)) return -1;
		return parseInt(part, 16);
	});
	return groups.length === 8 && groups.every(group => group >= 0 && group <= 0xffff) ? groups : null;
}

/** Parse `allowRanges` config value into validated CIDR rules. Throws on malformed entries. */
function parseAllowRanges(input: unknown): ParsedCidr[] {
	if (input === undefined || input === null) return [];
	if (!Array.isArray(input)) {
		throw new Error("ssrf.allowRanges must be an array of CIDR strings");
	}
	const rules: ParsedCidr[] = [];
	for (const entry of input) {
		if (typeof entry !== "string") {
			throw new Error(`ssrf.allowRanges entries must be strings, got ${typeof entry}`);
		}
		const rule = parseCidr(entry.trim());
		if (!rule) {
			throw new Error(`Invalid CIDR notation in ssrf.allowRanges: "${entry}"`);
		}
		rules.push(rule);
	}
	return rules;
}

/** Parse a single CIDR (e.g. "198.18.0.0/15", "fd00::/8") or bare host ("1.2.3.4"). Returns null if invalid. */
function parseCidr(raw: string): ParsedCidr | null {
	if (!raw) return null;
	const slash = raw.lastIndexOf("/");
	const addrPart = slash >= 0 ? raw.slice(0, slash) : raw;
	const prefixPart = slash >= 0 ? raw.slice(slash + 1) : null;
	// A slash must be followed by digits. Number("")/Number(" ") are 0, which
	// would silently turn "198.18.0.0/" into /0 and exempt every address.
	if (prefixPart !== null && !/^\d+$/.test(prefixPart)) return null;
	const version = net.isIP(addrPart);

	if (version === 4) {
		const bytes = ipv4ToBytes(addrPart);
		if (!bytes) return null;
		const prefix = prefixPart === null ? 32 : Number(prefixPart);
		if (!Number.isInteger(prefix) || prefix < 1 || prefix > 32) return null;
		return { bytes, prefix };
	}
	if (version === 6) {
		const groups = parseIPv6(addrPart);
		if (!groups) return null;
		const prefix = prefixPart === null ? 128 : Number(prefixPart);
		if (!Number.isInteger(prefix) || prefix < 1 || prefix > 128) return null;
		return { bytes: ipv6GroupsToBytes(groups), prefix };
	}
	return null;
}

function ipv4ToBytes(address: string): Uint8Array | null {
	const parts = address.split(".");
	if (parts.length !== 4) return null;
	const bytes = new Uint8Array(4);
	for (let i = 0; i < 4; i++) {
		const octet = Number(parts[i]);
		if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
		bytes[i] = octet;
	}
	return bytes;
}

function ipv6GroupsToBytes(groups: number[]): Uint8Array {
	const bytes = new Uint8Array(16);
	for (let i = 0; i < 8; i++) {
		bytes[i * 2] = groups[i] >> 8;
		bytes[i * 2 + 1] = groups[i] & 0xff;
	}
	return bytes;
}

function ipToBytes(address: string, version: number): Uint8Array | null {
	if (version === 4) return ipv4ToBytes(address);
	if (version === 6) {
		const groups = parseIPv6(address);
		return groups ? ipv6GroupsToBytes(groups) : null;
	}
	return null;
}

/** True if `address` (already validated as `ipVersion`) falls within any allowed CIDR. */
function isInAllowedRange(address: string, ipVersion: number, allowRanges: ParsedCidr[]): boolean {
	if (allowRanges.length === 0) return false;
	const addrBytes = ipToBytes(address, ipVersion);
	if (!addrBytes) return false;
	for (const rule of allowRanges) {
		// Only compare same-family rules (4-byte IPv4 vs 16-byte IPv6).
		if (rule.bytes.length !== addrBytes.length) continue;
		if (bytesMatchPrefix(addrBytes, rule.bytes, rule.prefix)) return true;
	}
	return false;
}

/** Compare the leading `prefix` bits of two equal-length byte arrays. */
function bytesMatchPrefix(addr: Uint8Array, network: Uint8Array, prefix: number): boolean {
	const fullBytes = prefix >> 3;
	const remBits = prefix & 7;
	for (let i = 0; i < fullBytes; i++) {
		if (addr[i] !== network[i]) return false;
	}
	if (remBits > 0 && fullBytes < addr.length) {
		const mask = (0xff << (8 - remBits)) & 0xff;
		if ((addr[fullBytes] & mask) !== (network[fullBytes] & mask)) return false;
	}
	return true;
}
