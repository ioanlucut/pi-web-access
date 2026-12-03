import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthFetchProfile } from "./auth-fetch.ts";
import { extractContent, type ExtractOptions } from "./extract.ts";
import type { LookupAddress } from "./ssrf-protection.ts";
import { extractVideo, extractVideoFrame, getLocalVideoDuration } from "./video-extract.ts";

vi.mock("node:fs", () => ({ existsSync: () => false }));
vi.mock("./video-extract.ts", () => ({
	isVideoFile: () => ({ absolutePath: "/video.mp4", mimeType: "video/mp4", sizeBytes: 1, maxSizeBytes: 100, withinUploadLimit: true }),
	extractVideo: vi.fn(),
	extractVideoFrame: vi.fn(),
	getLocalVideoDuration: vi.fn(),
}));
vi.mock("./chrome-cookies.ts", () => ({
	getBrowserCookiesForHosts: vi.fn(async () => ({ cookies: {}, warnings: [], cookieHeader: "session=secret" })),
	getLastBrowserCookieDiagnostic: () => null,
}));

beforeEach(() => {
	vi.mocked(extractVideoFrame).mockReset().mockResolvedValue({ data: "frame", mimeType: "image/jpeg" });
	vi.mocked(getLocalVideoDuration).mockReset().mockResolvedValue(30);
});

describe("local frame callers", () => {
	it.each<ExtractOptions>([
		{ timestamp: "7" },
		{ timestamp: "0-20" },
		{ timestamp: "7", frames: 3 },
		{ frames: 3 },
	])("passes cancellation to all subprocess calls for %j", async options => {
		const controller = new AbortController();
		const result = await extractContent("/video.mp4", controller.signal, options);
		expect(result.error).toBeNull();
		expect(extractVideoFrame).toHaveBeenCalled();
		for (const call of vi.mocked(extractVideoFrame).mock.calls) {
			expect(call[2]).toBe(controller.signal);
		}
	});

	it("passes cancellation to the duration probe", async () => {
		const controller = new AbortController();
		await extractContent("/video.mp4", controller.signal, { frames: 3 });
		expect(getLocalVideoDuration).toHaveBeenCalledExactlyOnceWith("/video.mp4", controller.signal);
	});

	it("does not report partial frame success after cancellation", async () => {
		const controller = new AbortController();
		vi.mocked(extractVideoFrame).mockImplementationOnce(async () => {
			controller.abort();
			return { data: "frame", mimeType: "image/jpeg" };
		});
		const result = await extractContent("/video.mp4", controller.signal, { timestamp: "0-20" });
		expect(result.error).toBe("Aborted");
		expect(result.frames).toBeUndefined();
	});
});

describe("provider timeout", () => {
	it("reports a provider deadline as an error while the caller still waits", async () => {
		vi.mocked(extractVideo).mockRejectedValueOnce(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
		const result = await extractContent("/video.mp4", new AbortController().signal);
		expect(result.error).toBe("The operation was aborted due to timeout");
	});

	it("reports caller cancellation as aborted", async () => {
		const controller = new AbortController();
		vi.mocked(extractVideo).mockImplementationOnce(async () => {
			controller.abort();
			throw new DOMException("The operation was aborted.", "AbortError");
		});
		const result = await extractContent("/video.mp4", controller.signal);
		expect(result.error).toBe("Aborted");
	});
});

describe("authenticated fetch", () => {
	const PROFILE: AuthFetchProfile = { name: "work", hosts: ["auth.test"], redirects: "same-origin", cache: "off" };
	const nativeFetch = globalThis.fetch;

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	/** Lookup that answers public for the first `publicAnswers` calls, then rebinds to loopback. */
	function rebindingLookup(publicAnswers: number) {
		let calls = 0;
		return vi.fn(async (): Promise<LookupAddress[]> => calls++ < publicAnswers
			? [{ address: "93.184.216.34", family: 4 }]
			: [{ address: "127.0.0.1", family: 4 }]);
	}

	/**
	 * Network fake: an unguarded request "reaches the wire" and is recorded; a guarded one goes
	 * to the real fetch, whose connection-time lookup rejects before any socket opens.
	 */
	function stubNetwork(firstResponse?: Response) {
		const wire: Array<string | null> = [];
		let calls = 0;
		vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
			if (calls++ === 0 && firstResponse) return firstResponse;
			if (init && "dispatcher" in init && init.dispatcher) return nativeFetch(input, init);
			wire.push(new Headers(init?.headers).get("cookie"));
			return new Response("internal", { headers: { "content-type": "text/plain" } });
		}));
		return wire;
	}

	beforeEach(() => {
		for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) vi.stubEnv(name, "");
	});

	it("rejects a first hop whose connection lookup rebinds to loopback, without sending the cookie", async () => {
		const wire = stubNetwork();
		const lookup = rebindingLookup(2);

		const result = await extractContent("https://auth.test/", undefined, { authFetchProfile: PROFILE, lookup });

		expect(result.error).toBe("fetch failed");
		// The extra call is the connection-time lookup that answered loopback.
		expect(lookup).toHaveBeenCalledTimes(3);
		expect(wire).toEqual([]);
	});

	it("rejects a redirect hop whose connection lookup rebinds to loopback, without sending the cookie", async () => {
		const wire = stubNetwork(new Response(null, { status: 302, headers: { location: "https://auth.test/next" } }));
		const lookup = rebindingLookup(3);

		const result = await extractContent("https://auth.test/", undefined, { authFetchProfile: PROFILE, lookup });

		expect(result.error).toBe("fetch failed");
		// The extra call is the connection-time lookup that answered loopback.
		expect(lookup).toHaveBeenCalledTimes(4);
		expect(wire).toEqual([]);
	});
});
