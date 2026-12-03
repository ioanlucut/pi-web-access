import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const S = vi.hoisted(async () => {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = mkdtempSync(join(tmpdir(), "web-access-index-"));
	process.env.PI_CODING_AGENT_DIR = root;
	process.env.PI_WEB_ACCESS_CACHE_ROOT = root;
	process.env.PI_ALLOW_BROWSER_COOKIES = "0";
	return { httpHandlers: [] as Array<(req: unknown, res: unknown) => Promise<void>>, httpServers: [] as Array<{ close: ReturnType<typeof vi.fn> }> };
});

vi.mock("node:http", async () => {
	const state = await S;
	return {
		default: {
			createServer: (handler: (req: unknown, res: unknown) => Promise<void>) => {
				state.httpHandlers.push(handler);
				const server = Object.assign(new EventEmitter(), {
					listen: (_port: unknown, _bind: unknown, callback: () => void) => queueMicrotask(callback),
					address: () => ({ port: 12345 }),
					close: vi.fn(),
				});
				state.httpServers.push(server);
				return server;
			},
		},
	};
});
vi.mock("./utils.ts", async (original) => ({
	...await original<typeof import("./utils.ts")>(),
	resolveCuratorNetworkConfig: () => ({ enabled: true, host: "offline.invalid", bind: "127.0.0.1" }),
}));
vi.mock("./gemini-search.ts", async (original) => ({ ...await original<typeof import("./gemini-search.ts")>(), search: vi.fn() }));
vi.mock("./extract.ts", () => ({ fetchAllContent: vi.fn() }));
vi.mock("./github-extract.ts", () => ({ clearCloneCache: vi.fn(), releaseClonesUnusedSince: vi.fn(), touchClones: vi.fn() }));

import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import extension from "./index.ts";
import { activityMonitor } from "./activity.ts";
import { fetchAllContent } from "./extract.ts";
import { search } from "./gemini-search.ts";
import { clearResults } from "./storage.ts";

const TERMINAL_COMMAND = "\x1b]52;c;YXVkaXQ=\x07";
const MODEL = { provider: "anthropic", id: "claude-haiku-4-5", input: ["text"], contextWindow: 200_000 };
const ANY_USAGE: Usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } };

type Handler = (event: { type: string }, ctx: unknown) => unknown;
type Tool = {
	execute: (...args: unknown[]) => Promise<{ content: Array<{ type: string; text?: string }>; details: Record<string, unknown>; usage?: Usage }>;
	renderCall: (args: unknown, theme: unknown) => { render(width: number): string[] };
	renderResult: (result: unknown, options: unknown, theme: unknown) => { render(width: number): string[] };
};

const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text };
const instances: Array<{ emit(event: string): Promise<void> }> = [];

function fakePi(sessionManager = SessionManager.inMemory()) {
	const handlers = new Map<string, Set<Handler>>();
	const tools = new Map<string, Tool>();
	const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
	const shortcuts = new Map<string, { handler(ctx: unknown): Promise<void> }>();
	let active: string[] = [];
	const modelCall = vi.fn(() => ({ result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "model text" }], usage: ANY_USAGE }) }));
	const pi = {
		on: (event: string, handler: Handler) => {
			if (!handlers.has(event)) handlers.set(event, new Set());
			handlers.get(event)!.add(handler);
		},
		registerTool: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); active.push(tool.name); },
		registerCommand: (name: string, command: { handler(args: string, ctx: unknown): Promise<void> }) => commands.set(name, command),
		registerShortcut: (key: string, shortcut: { handler(ctx: unknown): Promise<void> }) => shortcuts.set(key, shortcut),
		getAllTools: () => [...tools.values()],
		getActiveTools: () => active,
		setActiveTools: (names: string[]) => { active = names; },
		appendEntry: vi.fn((kind: string, data: unknown) => sessionManager.appendCustomEntry(kind, data)),
		sendMessage: vi.fn(),
		exec: vi.fn(() => { throw new Error("process spawn is not allowed in tests"); }),
	};
	const ctx = {
		cwd: process.env.PI_CODING_AGENT_DIR,
		hasUI: false,
		mode: "json",
		model: MODEL,
		scopedModels: [],
		sessionManager,
		modelRegistry: {
			getAvailable: () => [MODEL],
			getAll: () => [MODEL],
			find: (provider: string, id: string) => provider === MODEL.provider && id === MODEL.id ? MODEL : undefined,
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "offline" }),
			streamSimple: modelCall,
		},
		ui: { theme, notify: vi.fn(), setWidget: vi.fn(), select: vi.fn() },
	};
	const emit = async (event: string) => {
		for (const handler of handlers.get(event) ?? []) await handler({ type: event }, ctx);
	};
	extension(pi as never);
	const instance = { pi, ctx, emit, tools, commands, shortcuts, modelCall };
	instances.push(instance);
	return instance;
}

async function request(path: string, body: unknown) {
	const handler = (await S).httpHandlers.at(-1)!;
	const req = Object.assign(new EventEmitter(), { method: "POST", url: path, headers: { host: "localhost" }, destroy: vi.fn() });
	const res = {
		status: 0,
		text: "",
		socket: { destroyed: false },
		writableEnded: false,
		writeHead(status: number) { res.status = status; return res; },
		end(text = "") { res.text += text; res.writableEnded = true; },
		write(text: string) { res.text += text; return true; },
		flushHeaders() {},
	};
	const pending = handler(req, res);
	req.emit("data", Buffer.from(JSON.stringify(body)));
	req.emit("end");
	await pending;
	return res;
}

beforeEach(() => {
	clearResults();
	vi.mocked(search).mockResolvedValue({ provider: "exa", answer: "offline answer", results: [{ title: "Offline", url: "https://example.invalid", snippet: "snippet" }] } as never);
	vi.mocked(fetchAllContent).mockResolvedValue([{ url: "https://example.invalid", title: "Offline", content: "private source", error: null }]);
	vi.stubGlobal("fetch", vi.fn(() => { throw new Error("network is not allowed in tests"); }));
});

afterEach(async () => {
	for (const instance of instances.splice(0)) await instance.emit("session_shutdown");
	clearResults();
	activityMonitor.clear();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe("session ownership", () => {
	it("returns not found when another live session reads a fetched result", async () => {
		const owner = fakePi();
		await owner.emit("session_start");
		const fetched = await owner.tools.get("fetch_content")!.execute("fetch", { url: "https://example.invalid" }, undefined, undefined, owner.ctx);
		const other = fakePi();
		await other.emit("session_start");

		const read = await other.tools.get("get_search_content")!.execute("read", { responseId: fetched.details.responseId }, undefined, undefined, other.ctx);

		expect(read.details.error).toBe("Not found");
		expect(read.content[0].text).not.toContain("private source");
	});

	it("reads a result its branch journal references after the session restarts", async () => {
		const sessionManager = SessionManager.inMemory();
		const first = fakePi(sessionManager);
		await first.emit("session_start");
		const fetched = await first.tools.get("fetch_content")!.execute("fetch", { url: "https://example.invalid" }, undefined, undefined, first.ctx);
		await first.emit("session_shutdown");
		const restarted = fakePi(sessionManager);
		await restarted.emit("session_start");

		const read = await restarted.tools.get("get_search_content")!.execute("read", { responseId: fetched.details.responseId }, undefined, undefined, restarted.ctx);

		expect(read.content[0].text).toContain("private source");
	});

	it("keeps another session's curator open when a session starts", async () => {
		const owner = fakePi();
		await owner.emit("session_start");
		await owner.commands.get("websearch")!.handler("", owner.ctx);
		const server = (await S).httpServers.at(-1)!;

		await fakePi().emit("session_start");

		expect(server.close).not.toHaveBeenCalled();
	});
});

describe("terminal rendering of untrusted text", () => {
	it.each([
		["web_search call", "web_search", (tool: Tool) => tool.renderCall({ query: `q ${TERMINAL_COMMAND}` }, theme)],
		["web_search result", "web_search", (tool: Tool) => tool.renderResult({
			content: [{ type: "text", text: `answer ${TERMINAL_COMMAND}` }],
			details: { queryCount: 1, successfulQueries: 1, totalResults: 1, curated: true, curatedFrom: 1, curatedQueries: [{ query: "q", provider: "exa", answer: `a ${TERMINAL_COMMAND}`, sources: [{ title: `t ${TERMINAL_COMMAND}`, url: "https://example.invalid" }], error: null }] },
		}, { expanded: true, isPartial: false }, theme)],
		["web_search error", "web_search", (tool: Tool) => tool.renderResult({ content: [], details: { error: `failed ${TERMINAL_COMMAND}` } }, { expanded: true, isPartial: false }, theme)],
		["fetch_content call", "fetch_content", (tool: Tool) => tool.renderCall({ url: `https://example.invalid/${TERMINAL_COMMAND}` }, theme)],
		["fetch_content result", "fetch_content", (tool: Tool) => tool.renderResult({ content: [{ type: "text", text: "body" }], details: { urlCount: 1, title: `Remote ${TERMINAL_COMMAND}`, totalChars: 4 } }, { expanded: false, isPartial: false }, theme)],
		["get_search_content result", "get_search_content", (tool: Tool) => tool.renderResult({ content: [{ type: "text", text: `body ${TERMINAL_COMMAND}` }], details: { title: `Remote ${TERMINAL_COMMAND}`, contentLength: 4 } }, { expanded: true }, theme)],
	])("strips terminal control sequences from the %s", (_name, toolName, render) => {
		const output = render(fakePi().tools.get(toolName)!).render(200).join("\n");

		expect(output).not.toContain("\x1b]");
		expect(output).not.toContain("\x07");
	});

	it("strips terminal control sequences from a background fetch error message", async () => {
		const instance = fakePi();
		await instance.emit("session_start");
		vi.mocked(fetchAllContent).mockRejectedValueOnce(new Error(`failed ${TERMINAL_COMMAND}`));

		await instance.tools.get("web_search")!.execute("search", { query: "q", includeContent: true }, undefined, undefined, instance.ctx);

		await vi.waitFor(() => expect(instance.pi.sendMessage).toHaveBeenCalled());
		const [message] = vi.mocked(instance.pi.sendMessage).mock.calls.at(-1) as unknown as [{ customType: string; content: string }];
		expect(message.customType).toBe("web-search-error");
		expect(message.content).toContain("failed");
		expect(message.content).not.toContain("\x1b]");
	});

	it("strips terminal control sequences from curator results sent to the chat", async () => {
		const instance = fakePi();
		await instance.emit("session_start");
		await instance.commands.get("websearch")!.handler("", instance.ctx);
		const notice = vi.mocked(instance.ctx.ui.notify).mock.calls.map(([text]) => String(text)).find(text => text.includes("Open manually"))!;
		const token = new URL(notice.slice(notice.indexOf("http"))).searchParams.get("session");

		await request("/submit", { token, selected: [], summary: `approved ${TERMINAL_COMMAND}` });

		await vi.waitFor(() => expect(instance.pi.sendMessage).toHaveBeenCalled());

		const [message] = vi.mocked(instance.pi.sendMessage).mock.calls.at(-1) as unknown as [{ customType: string; content: Array<{ text: string }> }];
		expect(message.customType).toBe("web-search-results");
		expect(message.content[0].text).toContain("approved");
		expect(JSON.stringify(message.content)).not.toContain("\\u001b]");
	});

	it("strips terminal control sequences from the activity widget", async () => {
		const instance = fakePi();
		activityMonitor.logStart({ type: "api", query: `q ${TERMINAL_COMMAND}` });

		await instance.shortcuts.get("ctrl+shift+w")!.handler(instance.ctx);

		const lines = vi.mocked(instance.ctx.ui.setWidget).mock.calls.at(-1)![1] as string[];
		expect(lines.join("\n")).not.toContain("\x1b]");
	});
});

describe("nested model usage", () => {
	it("bills the auto-summary model call to the web_search result", async () => {
		const instance = fakePi();
		await instance.emit("session_start");

		const result = await instance.tools.get("web_search")!.execute("search", { query: "q", workflow: "auto-summary" }, undefined, undefined, instance.ctx);

		expect(result.usage).toEqual(ANY_USAGE);
	});

	it("bills curator rewrites and summary drafts to the web_search result", async () => {
		const instance = fakePi();
		instance.ctx.hasUI = true;
		await instance.emit("session_start");
		const updates: Array<{ details?: { curatorUrl?: string } }> = [];
		const pending = instance.tools.get("web_search")!.execute("curate", { query: "q", workflow: "summary-review" }, undefined, (update: { details?: { curatorUrl?: string } }) => updates.push(update), instance.ctx);
		await vi.waitFor(() => expect(updates.some(update => update.details?.curatorUrl)).toBe(true));
		const token = new URL(updates.find(update => update.details?.curatorUrl)!.details!.curatorUrl!).searchParams.get("session");

		await request("/rewrite", { token, query: "q" });
		await request("/summarize", { token, selected: [0] });
		await request("/submit", { token, selected: [0], summary: "approved" });

		expect((await pending).usage).toEqual({ ...ANY_USAGE, input: 20, output: 10, totalTokens: 30, cost: { ...ANY_USAGE.cost, input: 0.02, output: 0.04, total: 0.06 } });
	});
});
